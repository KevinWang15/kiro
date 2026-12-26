import * as crypto from "node:crypto";
import type { AnthropicMessage, MessagesRequest, SystemMessage } from "./types.ts";

export interface IClock {
  now(): number;
}

export interface ICacheStore {
  get(key: string): Promise<number | null>;
  set(key: string, tokenCount: number, ttlMs: number): Promise<void>;
  /** Live entries among `keys`; missing or expired keys are left out. */
  getMany(keys: string[]): Promise<Map<string, number>>;
}

export class SystemClock implements IClock {
  now(): number {
    return Date.now();
  }
}

export class MockClock implements IClock {
  private time: number;

  constructor(initialTime = 0) {
    this.time = initialTime;
  }

  now(): number {
    return this.time;
  }

  advance(ms: number): void {
    this.time += ms;
  }

  set(time: number): void {
    this.time = time;
  }
}

export class InMemoryCacheStore implements ICacheStore {
  private readonly entries = new Map<
    string,
    { tokenCount: number; expireAtMs: number }
  >();

  constructor(private readonly clock: IClock) {}

  async get(key: string): Promise<number | null> {
    const entry = this.entries.get(key);
    if (!entry) return null;
    if (this.clock.now() >= entry.expireAtMs) {
      this.entries.delete(key);
      return null;
    }
    return entry.tokenCount;
  }

  async set(key: string, tokenCount: number, ttlMs: number): Promise<void> {
    this.entries.set(key, { tokenCount, expireAtMs: this.clock.now() + ttlMs });
  }

  async getMany(keys: string[]): Promise<Map<string, number>> {
    const found = new Map<string, number>();
    for (const key of keys) {
      const tokenCount = await this.get(key);
      if (tokenCount !== null) found.set(key, tokenCount);
    }
    return found;
  }
}

function stableStringify(value: unknown): string {
  if (value === null || typeof value !== "object") return JSON.stringify(value);
  if (Array.isArray(value)) return `[${value.map(stableStringify).join(",")}]`;
  const keys = Object.keys(value as Record<string, unknown>).sort();
  return `{${keys.map((key) => `${JSON.stringify(key)}:${stableStringify((value as Record<string, unknown>)[key])}`).join(",")}}`;
}

function normalizeSystem(
  system: SystemMessage[] | string | undefined,
): unknown {
  if (!system) return [];
  const blocks: Record<string, unknown>[] =
    typeof system === "string"
      ? [{ type: "text", text: system }]
      : (system as unknown as Record<string, unknown>[]);
  return blocks.map(({ cache_control, type = "text", ...rest }) => {
    void cache_control;
    return { type, ...rest };
  });
}

function normalizeContent(content: string | unknown[]): unknown {
  const blocks: unknown[] =
    typeof content === "string"
      ? [{ type: "text", text: content }]
      : (content as unknown[]);
  return blocks.map((block) => {
    if (typeof block === "object" && block !== null) {
      const { cache_control, ...rest } = block as Record<string, unknown>;
      void cache_control;
      return rest;
    }
    return block;
  });
}

// hashes[k] identifies the conversation ID, system prompt and first k
// messages. Each hash chains the previous one (fixed-length hex) with the next
// message, so all prefixes cost one pass over the conversation.
function computePrefixHashes(
  system: SystemMessage[] | string | undefined,
  messages: AnthropicMessage[],
  conversationId?: string,
): string[] {
  let hash = crypto
    .createHash("sha256")
    .update(
      stableStringify({
        conversationId: conversationId ?? null,
        system: normalizeSystem(system),
      }),
    )
    .digest("hex");
  const hashes = [hash];
  for (const message of messages) {
    hash = crypto
      .createHash("sha256")
      .update(hash)
      .update(
        stableStringify({
          role: message.role,
          content: normalizeContent(message.content as string | unknown[]),
        }),
      )
      .digest("hex");
    hashes.push(hash);
  }
  return hashes;
}

export function computePrefixHash(
  system: SystemMessage[] | string | undefined,
  messages: AnthropicMessage[],
  conversationId?: string,
): string {
  return computePrefixHashes(system, messages, conversationId).at(-1)!;
}

export const CACHE_KEY_PREFIX = "kiro_cache_sim:";
// Same as Anthropic's default prompt cache lifetime.
export const STANDARD_CACHE_TTL_MS = 5 * 60 * 1000;

/** Per-attempt estimate. No message text or shared mutable state. */
export interface CacheSnapshot {
  readonly fullKey: string;
  readonly prefixTokens: number;
  // Only present for a whole-prompt breakpoint. Zero means a cache miss.
  readonly cachedInput?: number;
  readonly inputKey?: string;
}

// The last reply can disappear from the next context (for example, when
// thinking is dropped). A prompt hit covers the previous input, not that
// reply. Keep the two measurements separate and bound reads by current input.
export function promptCacheSplit(input: number, cachedInput: number) {
  // https://platform.claude.com/docs/en/build-with-claude/prompt-caching
  const minimum = 512; // Opus 5.5
  const eligible = input >= minimum;
  const read = eligible && cachedInput >= minimum ? Math.min(input, cachedInput) : 0;
  return {
    inputTokens: eligible ? 0 : input,
    cacheReadInputTokens: read,
    cacheCreationInputTokens: eligible ? input - read : 0,
  };
}

export class CacheSimulator {
  constructor(
    private readonly store: ICacheStore,
    private readonly ttlMs: number = STANDARD_CACHE_TTL_MS,
  ) {}

  // A prompt received within the TTL remains a hit even if the model
  // spends longer than the TTL producing the answer.
  async begin(
    system: SystemMessage[] | string | undefined,
    messages: AnthropicMessage[],
    conversationId?: string,
    breakpoint?: Pick<MessagesRequest, "model" | "tools">,
  ): Promise<CacheSnapshot> {
    // The context delta is still informative when a client moves its
    // breakpoint. Only the prompt read needs the stricter model/tool match.
    const keys = computePrefixHashes(system, messages, conversationId).map(
      (hash) => CACHE_KEY_PREFIX + hash,
    );
    const fullKey = keys[messages.length];
    const candidates = keys.slice(1, messages.length).reverse();
    const scope = breakpoint && crypto.createHash("sha256")
      .update(stableStringify([breakpoint.model, breakpoint.tools ?? []]))
      .digest("hex");
    const inputs = scope ? [fullKey, ...candidates].map(key => key + ":input:" + scope) : [];
    const cached = scope ? { inputKey: inputs[0], cachedInput: 0 } : {};
    try {
      const found = await this.store.getMany([...candidates, ...inputs]);
      for (const key of inputs) {
        const value = found.get(key);
        if (value !== undefined && value > 0) {
          cached.cachedInput = value;
          break;
        }
      }
      for (const key of candidates) {
        const prefixTokens = found.get(key);
        if (prefixTokens !== undefined && prefixTokens > 0)
          return { fullKey, prefixTokens, ...cached };
      }
    } catch (error) {
      console.warn("[CacheSimulator] Cache lookup failed:", error);
    }
    return { fullKey, prefixTokens: 0, ...cached };
  }

  // Retain the previous simulation policy for new writes. Only a complete
  // metered reply can seed a later request. Failed attempts are discarded.
  async finish(snapshot: CacheSnapshot, totalContextTokens: number, cacheableInput = 0): Promise<void> {
    if (!(totalContextTokens > 0)) return;
    try {
      await this.store.set(snapshot.fullKey, totalContextTokens, this.ttlMs);
      if (snapshot.inputKey)
        await this.store.set(snapshot.inputKey, cacheableInput, this.ttlMs);
    } catch (error) {
      console.warn("[CacheSimulator] Failed to store cache hash:", error);
    }
  }

  async simulate(
    system: SystemMessage[] | string | undefined,
    messages: AnthropicMessage[],
    totalContextTokens: number,
    conversationId?: string,
  ): Promise<number> {
    const snapshot = await this.begin(system, messages, conversationId);
    await this.finish(snapshot, totalContextTokens);
    return snapshot.prefixTokens;
  }
}
