import { v4 as uuidv4 } from "uuid";
import * as crypto from "crypto";
import * as os from "os";
import type { ProviderExtraConfig } from "./provider.ts";
import {
  isThinkingEnabled,
  resolveThinkingDisplay,
  type KiroEvent,
  type KiroRequest,
  type MessagesRequest,
  type SseEvent,
  type ContentBlock,
} from "./types.ts";
import { EventStreamDecoder, parseEventPayload } from "./parser.ts";
import {
  CreateResponseDecoder,
  type KiroIdeIdentity,
  type KiroModelApi,
} from "./create-response.ts";
import { convertRequest, overrideThinkingFromModelName } from "./converter.ts";
import {
  calculateTotalContextTokens,
  estimateInputTokens,
  estimateTokens,
} from "./token.ts";
import {
  CacheSimulator,
  type CacheSnapshot,
  promptCacheSplit,
  InMemoryCacheStore,
  SystemClock,
} from "./cache-simulation.ts";
import { sseEventToString, StreamContext } from "./stream.ts";
import { getConversationId, mapModel } from "./utils.ts";
import {
  InMemoryReasoningReplayStore,
  type ReasoningReplayStore,
} from "./reasoning-replay.ts";
import { KiroRefusalError, KiroUpstreamError } from "./errors.ts";
import { getStreamingProfileArn } from "./profile.ts";
import type { ModelControls } from "./model-fields.ts";
export { KiroRefusalError, KiroUpstreamError } from "./errors.ts";
import { UsageLog } from "./usage-log.ts";
import type { TokenSource } from "./provider-usage.ts";
import { calculateClaudeCost, type UsageTokens } from "../usage/pricing.ts";
import { getKiroRuntimeHost } from "./constants.ts";
import { isExternalIdpAccount } from "../accounts/credential-utils.ts";
import { createToolNameMap } from "./tool-names.ts";
import {
  effectiveKiroVersion,
  USAGE_API_KIRO_VERSION,
} from "./version.ts";

// ============================================================================
// Constants
// ============================================================================

const KIRO_INPUT_TOO_LONG_PATTERNS = [
  /\bCONTENT_LENGTH_EXCEEDS_THRESHOLD\b/i,
  /\binput content length exceeds threshold\b/i,
  /\bprompt is too long\b/i,
  /\binput is too long\b/i,
  /\binput too long\b/i,
  // CreateResponse's error code for the same condition.
  /\bcontext_length_exceeded\b/,
] as const;
const KIRO_IMPROPERLY_FORMED_REQUEST_PATTERNS = [
  /\bimproperly formed request\b/i,
] as const;

type KiroToolUse = { id: string; name: string; input: Record<string, unknown> };

type KiroAnalysisResult = {
  stopReason: string;
  inputTokens: number;
  outputTokens: number;
  cacheReadInputTokens: number;
  cacheCreationInputTokens: number;
  costHeaders: Record<string, string>;
};

export type KiroStreamSink = {
  onChunk: (chunk: string) => Promise<void> | void;
};

export type KiroStreamResult = {
  internalHeaders: Record<string, string>;
};

export type KiroUnrecoverableErrorReason =
  | "input_too_long"
  | "improperly_formed_request";

type KiroFailureEvent = Extract<
  KiroEvent,
  { type: "error" | "exception" | "refusal" }
>;

function isKiroFailureEvent(event: KiroEvent): event is KiroFailureEvent {
  return (
    event.type === "error" ||
    event.type === "exception" ||
    event.type === "refusal"
  );
}

function getKiroFailureMessage(event: KiroFailureEvent): string {
  if (event.type === "error") {
    const details = event.errorMessage ? `: ${event.errorMessage}` : "";
    return `Kiro upstream error ${event.errorCode}${details}`;
  }

  if (event.type === "exception") {
    const details = event.message ? `: ${event.message}` : "";
    return `Kiro upstream exception ${event.exceptionType}${details}`;
  }

  return event.message;
}

function getKiroFailureError(event: KiroFailureEvent): KiroUpstreamError {
  if (event.type === "refusal")
    return new KiroRefusalError(event.stopReason, event.message, event.upstream);
  return new KiroUpstreamError(
    event.type === "error" ? event.errorCode : event.exceptionType,
    getKiroFailureMessage(event),
    event.type,
    event.upstream,
  );
}

// Turns response bytes into KiroEvents for either chat API.
interface KiroEventDecoder {
  feed(chunk: Buffer): KiroEvent[];
  finish(): KiroEvent[];
}

class EventStreamEventDecoder implements KiroEventDecoder {
  constructor(private readonly usageLog?: UsageLog) {}

  private readonly decoder = new EventStreamDecoder();

  feed(chunk: Buffer): KiroEvent[] {
    this.decoder.feed(chunk);
    const events: KiroEvent[] = [];
    while (true) {
      const frame = this.decoder.decode();
      if (!frame) {
        const stats = this.decoder.getStats();
        if (stats.state === "stopped") {
          throw new Error(
            `Kiro event stream decoder stopped after ${stats.errorCount} parse errors`,
          );
        }
        return events;
      }
      const event = parseEventPayload(frame.payload, frame.headers, this.usageLog);
      if (event) events.push(event);
    }
  }

  finish(): KiroEvent[] {
    const stats = this.decoder.getStats();
    if (stats.state === "stopped") {
      throw new Error(
        `Kiro event stream decoder stopped after ${stats.errorCount} parse errors`,
      );
    }
    if (stats.bufferLength > 0) {
      throw new Error(
        `Kiro event stream ended with ${stats.bufferLength} undecoded trailing bytes`,
      );
    }
    return [];
  }
}

function createEventDecoder(api: KiroModelApi, usageLog?: UsageLog): KiroEventDecoder {
  return api === "createResponse"
    ? new CreateResponseDecoder(usageLog)
    : new EventStreamEventDecoder(usageLog);
}

// Longest the client goes without an SSE event while Kiro is still sending
// frames it can't see.
const PING_AFTER_MS = 5_000;

// Kiro sends a meteringEvent (the credits charged) as the last frame of every
// finished reply. When it is missing, Kiro closed the stream early: seen near
// the context limit or under load, with HTTP 200 and no error frame. Report
// that as an error instead of passing a cut-off reply off as end_turn.
export class KiroTruncatedError extends Error {
  constructor(textChars: number, toolUses: number) {
    super(
      `Kiro closed the stream before finishing the reply (no metering event; got ${textChars} chars of text, ${toolUses} tool calls)`,
    );
    this.name = "KiroTruncatedError";
  }
}

// Claude Code puts an "x-anthropic-billing-header: ...; cch=<hash>;" line in
// its system prompt. The cch value changes on every request, so leaving it in
// makes each system prompt unique, which breaks prefix matching (prompt cache)
// on every turn. Drop only the cch parameter; everything else stays.
const ANTHROPIC_BILLING_HEADER_LINE_PATTERN =
  /(x-anthropic-billing-header\s*:\s*)([^\r\n]*)/gi;
const CCH_BILLING_HEADER_PARAM_PATTERN = /^cch\s*=/i;

function stripCchFromAnthropicBillingHeaderText(text: string): string {
  return text.replace(
    ANTHROPIC_BILLING_HEADER_LINE_PATTERN,
    (match, prefix, value) => {
      let removed = false;
      const keptParams = String(value)
        .split(";")
        .map((param) => param.trim())
        .filter((param) => {
          if (!param) return false;
          if (CCH_BILLING_HEADER_PARAM_PATTERN.test(param)) {
            removed = true;
            return false;
          }
          return true;
        });

      if (!removed) return match;
      return keptParams.length > 0
        ? `${prefix}${keptParams.join("; ")};`
        : prefix;
    },
  );
}

export function stripBillingHeaderCch(requestBody: MessagesRequest): void {
  if (typeof requestBody.system === "string") {
    requestBody.system = stripCchFromAnthropicBillingHeaderText(
      requestBody.system,
    );
    return;
  }

  if (!Array.isArray(requestBody.system)) return;

  for (const systemBlock of requestBody.system) {
    if (typeof systemBlock?.text === "string") {
      systemBlock.text = stripCchFromAnthropicBillingHeaderText(
        systemBlock.text,
      );
    }
  }
}

// ============================================================================
// Utility Functions
// ============================================================================

/**
 * Generate machine ID from config
 */
export function generateMachineId(config: ProviderExtraConfig | null): string {
  // Use refreshToken (unique per user session) to avoid all users sharing the same machineId.
  // clientId is an application ID shared across all IdC users — not suitable as a fingerprint.
  const uniqueKey = config?.refreshToken
    ? `KotlinNativeAPI/${config.refreshToken}`
    : config?.clientIdHash || "KIRO_DEFAULT_MACHINE";
  return crypto.createHash("sha256").update(uniqueKey).digest("hex");
}

/**
 * Get system runtime info
 */
export function getSystemRuntimeInfo(): {
  osName: string;
  nodeVersion: string;
} {
  const osPlatform = os.platform();
  const nodeVersion = process.version.replace("v", "");

  return { osName: osPlatform, nodeVersion };
}

function isExternalIdpConfig(
  extraConfig?: ProviderExtraConfig | null,
): boolean {
  return isExternalIdpAccount(extraConfig || {});
}

/** The kind of token Kiro is told it receives, when it isn't an OAuth one. */
export function kiroTokenType(
  extraConfig?: ProviderExtraConfig | null,
): "API_KEY" | "EXTERNAL_IDP" | undefined {
  const authMethod = extraConfig?.authMethod?.trim().toLowerCase();
  if (authMethod === "api_key" || authMethod === "apikey") return "API_KEY";
  if (isExternalIdpConfig(extraConfig)) return "EXTERNAL_IDP";
  return undefined;
}

/** How the adapter names itself as the Kiro IDE on the IDE's own clients. */
export function kiroIdeIdentity(
  extraConfig?: ProviderExtraConfig | null,
): KiroIdeIdentity {
  const { osName, nodeVersion } = getSystemRuntimeInfo();
  return {
    kiroVersion: effectiveKiroVersion(),
    machineId: generateMachineId(extraConfig || null),
    osName,
    osRelease: os.release(),
    nodeVersion,
  };
}

/**
 * Build request headers (shared between streaming API and getUsageLimits)
 * Supports different API modes via apiName parameter
 */
export function buildHeaders(
  apiKey: string,
  extraConfig?: ProviderExtraConfig | null,
  apiName: "streaming" | "usageLimits" = "streaming",
): Record<string, string> {
  const isUsageApi = apiName === "usageLimits";
  const kiroVersion = isUsageApi
    ? USAGE_API_KIRO_VERSION
    : effectiveKiroVersion();
  const sdkVersion = isUsageApi ? "1.0.0" : "1.0.34";
  const api = isUsageApi ? "codewhispererruntime" : "codewhispererstreaming";
  const metrics = isUsageApi ? "m/N,E" : "m/E";
  const machineId = generateMachineId(extraConfig || null);
  const { osName, nodeVersion } = getSystemRuntimeInfo();

  // Different headers for different API endpoints
  const headers: Record<string, string> = {
    authorization: `Bearer ${apiKey}`,
    host: getKiroRuntimeHost(extraConfig),
    "amz-sdk-invocation-id": uuidv4(),
    connection: "close",
  };

  headers["x-amz-user-agent"] =
    `aws-sdk-js/${sdkVersion} KiroIDE-${kiroVersion}-${machineId}`;
  headers["user-agent"] =
    `aws-sdk-js/${sdkVersion} ua/2.1 os/${osName} lang/js md/nodejs#${nodeVersion} api/${api}#${sdkVersion} ${metrics} KiroIDE-${kiroVersion}-${machineId}`;

  const tokenType = kiroTokenType(extraConfig);
  if (tokenType === "API_KEY") {
    headers.tokentype = tokenType;
  } else if (tokenType) {
    headers.TokenType = tokenType;
  }

  if (apiName === "usageLimits") {
    // Headers for getUsageLimits API
    headers["amz-sdk-request"] = "attempt=1; max=1";
  } else {
    // Headers for streaming API (default)
    headers["content-type"] = "application/json";
    headers["x-amzn-codewhisperer-optout"] = "true";
    headers["x-amzn-kiro-agent-mode"] = "vibe";
    headers["amz-sdk-request"] = "attempt=1; max=3";
  }

  return headers;
}

/**
 * Ensure the model is a Claude model
 */
function ensureClaudeModel(model?: string): void {
  if (!model || !model.toLowerCase().includes("claude")) {
    throw new Error("Kiro provider only supports Claude models.");
  }
}

function stringifyKiroErrorPayload(response?: unknown, error?: string): string {
  const parts: string[] = [];

  if (typeof error === "string" && error.trim()) {
    parts.push(error);
  }

  if (Buffer.isBuffer(response)) {
    parts.push(response.toString("utf-8"));
  } else if (typeof response === "string") {
    parts.push(response);
  } else if (response !== undefined && response !== null) {
    try {
      parts.push(JSON.stringify(response));
    } catch {
      // Ignore serialization errors and fall back to what we already have.
    }
  }

  return parts.join(" ");
}

export function getKiroUnrecoverableErrorReason(
  statusCode?: number | null,
  response?: unknown,
  error?: string,
): KiroUnrecoverableErrorReason | undefined {
  if (statusCode != null && (statusCode < 400 || statusCode >= 500)) {
    return undefined;
  }

  const payload = stringifyKiroErrorPayload(response, error);
  if (!payload) return undefined;

  if (KIRO_INPUT_TOO_LONG_PATTERNS.some((pattern) => pattern.test(payload))) {
    return "input_too_long";
  }

  if (
    KIRO_IMPROPERLY_FORMED_REQUEST_PATTERNS.some((pattern) =>
      pattern.test(payload),
    )
  ) {
    return "improperly_formed_request";
  }

  return undefined;
}

// ============================================================================
// Response Building
// ============================================================================

/**
 * Build Anthropic message response (non-streaming)
 */
function buildClaudeMessage(
  content: ContentBlock[],
  model: string,
  inputTokens: number,
  cacheCreationInputTokens: number,
  outputTokens: number,
  stopReason: string,
  cacheReadInputTokens: number = 0,
): Record<string, unknown> {
  const messageId = `msg_${uuidv4().replace(/-/g, "")}`;

  return {
    id: messageId,
    type: "message",
    role: "assistant",
    model,
    stop_reason: stopReason,
    stop_sequence: null,
    usage: {
      input_tokens: inputTokens,
      output_tokens: outputTokens,
      cache_creation_input_tokens: cacheCreationInputTokens,
      cache_read_input_tokens: cacheReadInputTokens,
    },
    content,
  };
}

// ============================================================================
// Main Handler Class
// ============================================================================

export default class KiroApiProviderHandler {
  private readonly cacheSimulator: CacheSimulator;

  constructor(
    cacheSimulator?: CacheSimulator,
    private readonly reasoningReplay: ReasoningReplayStore = new InMemoryReasoningReplayStore(),
  ) {
    this.cacheSimulator =
      cacheSimulator ??
      new CacheSimulator(new InMemoryCacheStore(new SystemClock()));
  }

  /**
   * Build request headers
   */
  buildHeaders(
    apiKey: string,
    extraConfig?: ProviderExtraConfig | null,
  ): Record<string, string> {
    return buildHeaders(apiKey, extraConfig, "streaming");
  }

  /**
   * Transform Anthropic request to Kiro request
   */
  transformRequestBody(
    originalBody: MessagesRequest,
    extraConfig: ProviderExtraConfig | null,
    modelControls?: (modelId: string) => ModelControls | undefined,
  ): KiroRequest {
    stripBillingHeaderCch(originalBody);
    ensureClaudeModel(originalBody?.model);

    // Override thinking config from model name if needed
    overrideThinkingFromModelName(originalBody);

    const result = convertRequest(originalBody, {
      resolveReasoning: (signature) => this.reasoningReplay.get(signature),
      modelControls,
    });

    const request: KiroRequest = { ...result };

    const profileArn = getStreamingProfileArn(extraConfig);
    if (profileArn) request.profileArn = profileArn;

    return request;
  }

  private decodeEvents(
    responseBody: Buffer | string,
    requestBody: MessagesRequest,
    api: KiroModelApi,
    usageLog?: UsageLog,
  ): KiroEvent[] {
    const toolNames = createToolNameMap(requestBody);
    const body = Buffer.isBuffer(responseBody)
      ? responseBody
      : Buffer.from(responseBody, "utf-8");
    const parsed: KiroEvent[] = [];

    if (api === "createResponse") {
      const decoder = new CreateResponseDecoder(usageLog);
      parsed.push(...decoder.feed(body), ...decoder.finish());
    } else {
      const decoder = new EventStreamDecoder();
      decoder.feed(body);
      for (const frame of decoder.decodeAll()) {
        const event = parseEventPayload(frame.payload, frame.headers, usageLog);
        if (event) parsed.push(event);
      }
    }

    const events: KiroEvent[] = [];
    for (const event of parsed) {
      const restored = toolNames.restore(event);
      if (restored) events.push(restored);
    }
    return events;
  }

  beginUsage(request: MessagesRequest): Promise<CacheSnapshot> {
    const content = request.messages.at(-1)?.content;
    const marker = (Array.isArray(content) && content.at(-1)?.cache_control) || request.cache_control;
    const cachePrompt = marker?.type === "ephemeral" && (!marker.ttl || marker.ttl === "5m")
      && mapModel(request.model) === "claude-opus-5.5";
    return this.cacheSimulator.begin(
      request.system,
      request.messages,
      getConversationId(request.metadata),
      cachePrompt ? request : undefined,
    );
  }

  private async analyzeEvents(
    events: KiroEvent[],
    requestBody: MessagesRequest,
    modifiedRequestBody: KiroRequest,
    usageLog?: UsageLog,
    snapshot?: CacheSnapshot,
  ): Promise<KiroAnalysisResult> {
    let textContent = "";
    let reasoningText = "";
    const toolUses: KiroToolUse[] = [];
    let hasToolUse = false;
    let stopReason = "end_turn";
    let contextTotalTokens: number | null = null;
    let creditConsumption: number | null = null;
    let counters: UsageTokens | undefined;
    // CreateResponse says the reply finished even if it reports no credits.
    let responseEnded = false;

    const toolJsonBuffers = new Map<string, string>();

    for (const event of events) {
      switch (event.type) {
        case "assistantResponse":
          textContent += event.content;
          break;

        case "reasoning":
          reasoningText += event.text;
          break;

        case "toolUse": {
          hasToolUse = true;
          const buffer = toolJsonBuffers.get(event.data.toolUseId) || "";
          toolJsonBuffers.set(event.data.toolUseId, buffer + event.data.input);

          if (event.data.stop) {
            const fullInput = toolJsonBuffers.get(event.data.toolUseId) || "{}";
            let input: Record<string, unknown>;
            try {
              input = JSON.parse(fullInput);
            } catch {
              input = {};
            }

            toolUses.push({
              id: event.data.toolUseId,
              name: event.data.name,
              input,
            });
          }
          break;
        }

        case "tokenUsage":
          counters = event.data; // The last complete snapshot wins.
          break;

        case "contextUsage":
          if (event.data.percentage > 0) {
            contextTotalTokens = calculateTotalContextTokens(
              event.data.percentage,
              modifiedRequestBody.conversationState.currentMessage
                .userInputMessage.modelId,
            );
          }
          if (event.data.percentage >= 100) {
            stopReason = "model_context_window_exceeded";
          }
          break;

        case "creditConsumption":
          creditConsumption = event.data.amount;
          break;

        case "responseEnd":
          responseEnded = true;
          if (event.stopReason) stopReason = event.stopReason;
          break;

        case "exception":
        case "error":
        case "refusal":
          throw getKiroFailureError(event);
      }
    }

    if (creditConsumption === null && !responseEnded) {
      throw new KiroTruncatedError(textContent.length, toolJsonBuffers.size);
    }

    if (hasToolUse && stopReason === "end_turn") {
      stopReason = "tool_use";
    }

    const totalContextTokens = counters
      ? counters.input_tokens + counters.output_tokens +
        counters.cache_read_input_tokens + counters.cache_creation_input_tokens
      : contextTotalTokens ?? 0;
    const basis = snapshot ?? await this.beginUsage(requestBody);
    const prevTotalContextTokens = basis.prefixTokens;

    let cacheCreationInputTokens: number;
    let cacheReadInputTokens: number;
    let inputTokens: number;
    let outputTokens: number;

    const N = requestBody.messages.length;
    // The public count_tokens API floors an empty input at one. Using that
    // floor for a nonexistent prefix invents cache writes on single turns.
    const hasPrefix = requestBody.system?.length || requestBody.tools?.length;
    const sysEst = hasPrefix
      ? estimateInputTokens(requestBody.system, [], requestBody.tools)
      : 0;
    const newMsgEst = estimateInputTokens(
      undefined,
      [requestBody.messages[N - 1]],
      undefined,
    );

    let prevTurnEst = 0;
    if (N >= 3) {
      prevTurnEst = estimateInputTokens(
        undefined,
        requestBody.messages.slice(N - 3, N - 1),
        undefined,
      );
    }

    let histEst = 0;
    if (N >= 5) {
      histEst = estimateInputTokens(
        undefined,
        requestBody.messages.slice(0, N - 3),
        undefined,
      );
    }

    const outputTextEst = estimateTokens(textContent + reasoningText);
    const outputToolEst = toolUses.reduce(
      (sum, tu) => sum + estimateTokens(JSON.stringify(tu.input)),
      0,
    );
    const outEst = outputTextEst + outputToolEst;

    let source: TokenSource;
    if (counters) {
      source = "provider";
      inputTokens = counters.input_tokens;
      outputTokens = counters.output_tokens;
      cacheReadInputTokens = counters.cache_read_input_tokens;
      cacheCreationInputTokens = counters.cache_creation_input_tokens;
    } else if (totalContextTokens > 0) {
      source = "context";
      // Discard a stale prefix when the upstream context has shrunk.
      const prevTotal =
        prevTotalContextTokens < totalContextTokens ? prevTotalContextTokens : 0;
      const delta = totalContextTokens - prevTotal;

      if (prevTotal === 0) {
        outputTokens = Math.min(outEst, delta - 1);
        const remainingInput = delta - outputTokens;

        const inputSideEst = sysEst + histEst + prevTurnEst + newMsgEst;
        if (inputSideEst > 0) {
          inputTokens = Math.max(1, Math.round((remainingInput * newMsgEst) / inputSideEst));
          cacheCreationInputTokens = Math.max(0, remainingInput - inputTokens);
        } else {
          cacheCreationInputTokens = remainingInput;
          inputTokens = 0;
        }
        cacheReadInputTokens = 0;
      } else {
        const newTotalEst = newMsgEst + outEst;
        if (newTotalEst > 0) {
          outputTokens = Math.min(delta - 1, Math.round((delta * outEst) / newTotalEst));
          inputTokens = Math.max(0, delta - outputTokens);
        } else {
          outputTokens = 0;
          inputTokens = delta;
        }

        const readEst = sysEst + histEst;
        const creationEst = prevTurnEst;
        const cachedTotalEst = readEst + creationEst;

        if (cachedTotalEst > 0) {
          cacheReadInputTokens = Math.round(
            (prevTotal * readEst) / cachedTotalEst,
          );
          cacheCreationInputTokens = Math.max(
            0,
            prevTotal - cacheReadInputTokens,
          );
        } else {
          cacheReadInputTokens = prevTotal;
          cacheCreationInputTokens = 0;
        }
      }
    } else {
      source = "local";
      outputTokens = outEst;
      inputTokens = newMsgEst;

      if (N === 1) {
        cacheReadInputTokens = 0;
        cacheCreationInputTokens = sysEst;
      } else {
        cacheReadInputTokens = sysEst + histEst;
        cacheCreationInputTokens = prevTurnEst;
      }
    }

    if (source === "context" && basis.cachedInput !== undefined) {
      ({ inputTokens, cacheReadInputTokens, cacheCreationInputTokens } =
        promptCacheSplit(totalContextTokens - outputTokens, basis.cachedInput));
    }
    await this.cacheSimulator.finish(
      basis, totalContextTokens, cacheReadInputTokens + cacheCreationInputTokens,
    );
    const tokens: UsageTokens = {
      input_tokens: inputTokens,
      output_tokens: outputTokens,
      cache_read_input_tokens: cacheReadInputTokens,
      cache_creation_input_tokens: cacheCreationInputTokens,
    };
    const costBreakdown = calculateClaudeCost(requestBody.model, tokens);
    usageLog?.finish(
      modifiedRequestBody.conversationState.currentMessage.userInputMessage.modelId,
      source,
      contextTotalTokens,
      creditConsumption,
      tokens,
      costBreakdown.total_cost_usd,
    );

    const costHeaders: Record<string, string> = {
      "x-kiro-token-source": source,
      "x-cost-usd": String(costBreakdown.total_cost_usd),
      "x-cost-input-usd": String(costBreakdown.input_cost_usd),
      "x-cost-output-usd": String(costBreakdown.output_cost_usd),
      "x-cost-cache-read-usd": String(costBreakdown.cache_read_cost_usd),
      "x-cost-cache-creation-usd": String(
        costBreakdown.cache_creation_cost_usd,
      ),
      "x-usage-input-tokens": String(inputTokens),
      "x-usage-output-tokens": String(outputTokens),
      "x-usage-cache-read-input-tokens": String(cacheReadInputTokens),
      "x-usage-cache-creation-input-tokens": String(cacheCreationInputTokens),
    };

    if (creditConsumption !== null) {
      costHeaders["x-kiro-credit-consumption"] = String(creditConsumption);
    }

    return {
      stopReason,
      inputTokens,
      outputTokens,
      cacheReadInputTokens,
      cacheCreationInputTokens,
      costHeaders,
    };
  }

  private createStreamContext(request: MessagesRequest): StreamContext {
    return new StreamContext(
      request.model,
      0,
      isThinkingEnabled(request.thinking),
      resolveThinkingDisplay(request.model, request.thinking),
      (signature, thinking) => this.reasoningReplay.set(signature, thinking),
    );
  }

  /** Structural diagnostics only: never include prompt text or signatures. */
  getReplayDiagnostics(request: MessagesRequest, upstream: KiroRequest): Record<string, number> {
    const stats = {
      input_messages: request.messages.length,
      thinking_blocks: 0,
      signed_thinking_blocks: 0,
      empty_signed_thinking_blocks: 0,
      replay_cache_hits: 0,
      replay_cache_misses: 0,
      replay_text_mismatches: 0,
      input_redacted_blocks: 0,
      history_messages: upstream.conversationState.history?.length ?? 0,
      native_reasoning_blocks: 0,
      empty_native_reasoning_blocks: 0,
      native_redacted_blocks: 0,
      consecutive_assistant_entries: 0,
    };
    for (const message of request.messages) {
      if (message.role !== "assistant" || !Array.isArray(message.content)) continue;
      for (const block of message.content) {
        if (block.type === "redacted_thinking") stats.input_redacted_blocks++;
        if (block.type !== "thinking") continue;
        stats.thinking_blocks++;
        if (!block.signature) continue;
        stats.signed_thinking_blocks++;
        if (!block.thinking) stats.empty_signed_thinking_blocks++;
        const saved = this.reasoningReplay.get(block.signature);
        if (saved === undefined) stats.replay_cache_misses++;
        else {
          stats.replay_cache_hits++;
          if (block.thinking && saved !== block.thinking) stats.replay_text_mismatches++;
        }
      }
    }
    let previousAssistant = false;
    for (const message of upstream.conversationState.history ?? []) {
      const assistant = "assistantResponseMessage" in message;
      if (assistant) {
        if (previousAssistant) stats.consecutive_assistant_entries++;
        const reasoning = message.assistantResponseMessage.reasoningContent;
        if (reasoning && "reasoningText" in reasoning) {
          stats.native_reasoning_blocks++;
          if (!reasoning.reasoningText.text) stats.empty_native_reasoning_blocks++;
        } else if (reasoning && "redactedContent" in reasoning) stats.native_redacted_blocks++;
      }
      previousAssistant = assistant;
    }
    return stats;
  }

  private collectContent(
    events: KiroEvent[],
    request: MessagesRequest,
    modifiedRequest: KiroRequest,
  ): ContentBlock[] {
    // Assemble JSON with the SSE state machine so each reasoning block keeps
    // its own signature and position relative to text and tools.
    const ctx = this.createStreamContext(request);
    const content: ContentBlock[] = [];
    const toolJson = new Map<number, string>();
    const collect = (events: SseEvent[]) => {
      for (const { event, data } of events) {
        const index = data.index as number;
        if (event === "content_block_start") {
          content[index] = { ...(data.content_block as ContentBlock) };
        } else if (event === "content_block_delta") {
          const block = content[index];
          const delta = data.delta as Record<string, string>;
          if (delta.type === "thinking_delta") block.thinking += delta.thinking;
          else if (delta.type === "signature_delta") block.signature += delta.signature;
          else if (delta.type === "text_delta") block.text += delta.text;
          else if (delta.type === "input_json_delta")
            toolJson.set(index, (toolJson.get(index) ?? "") + delta.partial_json);
        } else if (event === "content_block_stop" && content[index]?.type === "tool_use") {
          try {
            content[index].input = JSON.parse(toolJson.get(index) || "{}");
          } catch {
            content[index].input = {};
          }
        }
      }
    };
    collect(ctx.generateInitialEvents());
    for (const event of events) {
      collect(ctx.processKiroEvent(
        event,
        modifiedRequest.conversationState.currentMessage.userInputMessage.modelId,
      ));
    }
    collect(ctx.generateFinalEvents());
    return content;
  }

  async streamResponse(
    responseStream: AsyncIterable<Buffer | Uint8Array>,
    requestBody: MessagesRequest,
    modifiedRequestBody: KiroRequest,
    sink: KiroStreamSink,
    api: KiroModelApi = "generateAssistantResponse",
    snapshot?: CacheSnapshot,
  ): Promise<KiroStreamResult> {
    const toolNames = createToolNameMap(requestBody);
    snapshot ??= await this.beginUsage(requestBody);
    const usageLog = UsageLog.start(api, true);
    const decoder = createEventDecoder(api, usageLog);
    // A fully cached prompt can have zero uncached input. Claude Code keeps
    // the opening input count in that case, so a provisional prompt estimate
    // would be counted twice. Publish usage only once it is known at message_delta.
    const ctx = this.createStreamContext(requestBody);
    const events: KiroEvent[] = [];
    let lastWriteAt = Date.now();

    const emitSseEvent = async (event: SseEvent): Promise<void> => {
      lastWriteAt = Date.now();
      await sink.onChunk(sseEventToString(event));
    };

    // Kiro has answered (HTTP 200), so the message has started.
    for (const event of ctx.generateInitialEvents()) {
      await emitSseEvent(event);
    }

    const handleEvent = async (parsed: KiroEvent): Promise<void> => {
      const event = toolNames.restore(parsed);
      if (isKiroFailureEvent(event)) {
        throw getKiroFailureError(event);
      }

      events.push(event);

      const sseEvents = ctx.processKiroEvent(
        event,
        modifiedRequestBody.conversationState.currentMessage.userInputMessage
          .modelId,
      );
      for (const sseEvent of sseEvents) {
        await emitSseEvent(sseEvent);
      }
      // Kiro is sending something the client doesn't see (e.g. reasoning
      // with display "omitted"). Say so with a ping. Pings only follow
      // real Kiro frames: if Kiro goes quiet, so does the client.
      if (!sseEvents.length && Date.now() - lastWriteAt >= PING_AFTER_MS) {
        await emitSseEvent({ event: "ping", data: { type: "ping" } });
      }
    };

    for await (const chunk of responseStream) {
      for (const event of decoder.feed(Buffer.from(chunk))) {
        await handleEvent(event);
      }
    }
    for (const event of decoder.finish()) {
      await handleEvent(event);
    }

    const analysis = await this.analyzeEvents(
      events,
      requestBody,
      modifiedRequestBody,
      usageLog,
      snapshot,
    );

    const finalEvents = ctx.generateFinalEvents();
    for (const sseEvent of finalEvents) {
      if (sseEvent.event === "message_delta") {
        sseEvent.data.usage = {
          input_tokens: analysis.inputTokens,
          output_tokens: analysis.outputTokens,
          cache_creation_input_tokens: analysis.cacheCreationInputTokens,
          cache_read_input_tokens: analysis.cacheReadInputTokens,
        };
      }
      await emitSseEvent(sseEvent);
    }

    return { internalHeaders: analysis.costHeaders };
  }

  /**
   * Transform Kiro responses to Anthropic JSON or SSE.
   *
   * Prefer complete provider usage. Otherwise estimate from the context
   * percentage or, if unavailable, from the local request and response.
   */
  async transformResponseBody(
    statusCode: number,
    responseBody: Buffer | string,
    requestBody: MessagesRequest,
    modifiedRequestBody: KiroRequest,
    api: KiroModelApi = "generateAssistantResponse",
    snapshot?: CacheSnapshot,
  ): Promise<{ body: unknown; headers?: Record<string, string> }> {
    if (statusCode != 200) {
      // Preserve the original provider body for the pool's error diagnostics.
      const responseString = Buffer.isBuffer(responseBody)
        ? responseBody.toString()
        : Buffer.from(responseBody, "utf-8").toString();

      // Plain text and HTML remain available in full; JSON parsing must not
      // replace the upstream failure or cut off the useful part of its message.
      let parsedBody: unknown;
      try {
        parsedBody = JSON.parse(responseString);
      } catch {
        parsedBody = responseString;
      }
      return { body: parsedBody };
    }

    const usageLog = UsageLog.start(api, false);
    const events = this.decodeEvents(responseBody, requestBody, api, usageLog);
    const analysis = await this.analyzeEvents(
      events,
      requestBody,
      modifiedRequestBody,
      usageLog,
      snapshot,
    );

    // Streaming requests never come through here: the pool streams them live
    // via streamResponse(). A fully read reply is always returned as JSON.
    const response = buildClaudeMessage(
      this.collectContent(events, requestBody, modifiedRequestBody),
      requestBody.model,
      analysis.inputTokens,
      analysis.cacheCreationInputTokens,
      analysis.outputTokens,
      analysis.stopReason,
      analysis.cacheReadInputTokens,
    );

    return {
      body: response,
      headers: { "content-type": "application/json", ...analysis.costHeaders },
    };
  }
}
