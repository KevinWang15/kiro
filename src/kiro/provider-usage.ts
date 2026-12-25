import type { UsageTokens } from "../usage/pricing.ts";

const sources = ["provider", "context", "local"] as const;
export type TokenSource = (typeof sources)[number];
export function tokenSource(value: unknown): TokenSource | undefined {
  return sources.find((source) => source === value);
}

function count(value: unknown): value is number {
  return Number.isSafeInteger(value) && (value as number) >= 0;
}

function snapshot(tokens: UsageTokens): UsageTokens | undefined {
  const counts = Object.values(tokens);
  if (!counts.every(count)) return;
  const total = counts.reduce((sum, n) => sum + n, 0);
  // Some transports send an empty placeholder before finalizing the bill.
  if (total > 0 && Number.isSafeInteger(total)) return tokens;
}

// Kiro metadataEvent.tokenUsage has disjoint input buckets. Do not add
// successive snapshots or merge a partial one with a local estimate.
export function metadataUsage(raw: unknown): UsageTokens | undefined {
  if (!raw || typeof raw !== "object") return;
  const usage = raw as Record<string, unknown>;
  const input = usage.uncachedInputTokens;
  const output = usage.outputTokens;
  const read =
    usage.cacheReadInputTokens === undefined ? 0 : usage.cacheReadInputTokens;
  const write =
    usage.cacheWriteInputTokens === undefined ? 0 : usage.cacheWriteInputTokens;
  if (!count(input) || !count(output) || !count(read) || !count(write)) return;
  return snapshot({
    input_tokens: input,
    output_tokens: output,
    cache_read_input_tokens: read,
    cache_creation_input_tokens: write,
  });
}

// Standard Responses usage, when present, includes cached input in input_tokens
// and reasoning in output_tokens. Kiro often reports only credits and context.
export function responseUsage(
  usage?: Record<string, unknown>,
): UsageTokens | undefined {
  if (!usage) return;
  const {
    input_tokens: input,
    output_tokens: output,
    input_tokens_details: details,
  } = usage;
  if (!count(input) || !count(output)) return;
  if (
    details != null &&
    (typeof details !== "object" || Array.isArray(details))
  )
    return;
  const cached = (details as Record<string, unknown> | undefined)
    ?.cached_tokens;
  const read = cached === undefined ? 0 : cached;
  if (!count(read) || read > input) return;
  if (usage.total_tokens !== undefined && usage.total_tokens !== input + output)
    return;
  return snapshot({
    input_tokens: input - read,
    output_tokens: output,
    cache_read_input_tokens: read,
    cache_creation_input_tokens: 0,
  });
}
