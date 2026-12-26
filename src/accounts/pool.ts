import axios from "axios";
import { createHash, randomUUID } from "node:crypto";
import KiroApiProviderHandler, {
  buildHeaders,
  getKiroUnrecoverableErrorReason,
  kiroIdeIdentity,
  kiroTokenType,
  KiroUpstreamError,
  KiroTruncatedError,
} from "../kiro/handler.ts";
import {
  createResponseHeaders,
  featureConfigHeaders,
  featureConfigQuery,
  FEATURE_CONFIG_TIMEOUT_MS,
  ModelApiSelector,
  parseFeatureConfiguration,
  toCreateResponseRequest,
  type KiroModelApi,
} from "../kiro/create-response.ts";
import { AccountCache } from "../kiro/account-cache.ts";
import {
  addModels,
  controlsForModel,
  fieldEffort,
  MODEL_LIST_MAX_PAGES,
  MODEL_LIST_RETRY_MS,
  MODEL_LIST_TIMEOUT_MS,
  MODEL_LIST_TTL_MS,
  type ModelCatalog,
} from "../kiro/model-fields.ts";
import { getEffectiveProfileArn } from "../kiro/profile.ts";
import { CacheSimulator } from "../kiro/cache-simulation.ts";
import { SqliteCacheStore } from "../kiro/sqlite-cache.ts";
import { SqliteReasoningReplayStore } from "../kiro/reasoning-replay.ts";
import {
  getKiroRuntimeBaseUrl,
  getKiroServiceBaseUrl,
} from "../kiro/constants.ts";
import { extractSessionId } from "../kiro/utils.ts";
import { tokenSource } from "../kiro/provider-usage.ts";
import { hasWebSearchTool, handleWebSearchRequest } from "../kiro/websearch.ts";
import { rewriteAgentLabelRequest } from "../kiro/agent-label.ts";
import type { KiroRequest, MessagesRequest } from "../kiro/types.ts";
import { kiroErrorResponse, type KiroErrorDiagnostics } from "../kiro/errors.ts";
import type { McpShimConfig } from "../kiro/mcp-shim.ts";
import type { ProviderExtraConfig } from "../kiro/provider.ts";
import { buildAgentFromProxy } from "../proxy.ts";
import { config } from "../config.ts";
import type { AccountRepository } from "./repository.ts";
import type { ProxyRepository } from "./proxies.ts";
import type { TokenManager } from "./token-manager.ts";
import type { UsageRepository } from "../usage/repository.ts";
import type { AccountRecord, KiroCredentials } from "./types.ts";
import { parseCredentials } from "./types.ts";
import { normalizeKiroExtraConfigAliases } from "./token-manager.ts";

// Routing log: one JSON line per decision/attempt, grep-able by "[route]".
function routeLog(event: string, fields: Record<string, unknown>): void {
  console.log(`[route] ${JSON.stringify({ t: new Date().toISOString(), event, ...fields })}`);
}
function shortSession(userId: unknown): string {
  const id = typeof userId === "string" ? userId : "";
  const value = (id && extractSessionId(id)) || id;
  return value ? `…${value.slice(-8)}` : "(none)";
}

const AUTO_DISABLE_RETRY_COUNT = 5;
const AUTO_DISABLE_RETRY_DELAY_MS = 2000;
const STICKINESS_TTL_MS = 7 * 24 * 60 * 60 * 1000;

export interface KiroStreamSink {
  onHeaders?: (
    status: number,
    headers: Record<string, unknown>,
  ) => Promise<void> | void;
  onChunk: (chunk: string) => Promise<void> | void;
}

export interface PoolResult {
  success: boolean;
  statusCode?: number;
  response?: unknown;
  responseHeaders?: Record<string, unknown>;
  streamed?: boolean;
  error?: string;
  isUnrecoverable?: boolean;
  unrecoverableReason?: string;
  credentialError?: boolean;
  accountId?: number;
  api?: KiroModelApi;
  // The reasoning effort sent to Kiro as a request field.
  effort?: string;
}

interface AttemptOptions {
  sink?: KiroStreamSink;
  abortSignal?: AbortSignal;
  requestHeaders?: Record<string, unknown>;
}

// What "Send test request" asks for unless told otherwise: the smallest
// current model, so a check costs little.
const ACCOUNT_TEST_MODEL = "claude-haiku-5-5";

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function shouldAutoDisableCredential(result: PoolResult): boolean {
  return (
    result.credentialError !== false &&
    (result.statusCode === 401 || result.statusCode === 403)
  );
}

export function isQuotaExhausted(
  statusCode?: number,
  response?: unknown,
  error?: string,
): boolean {
  if (statusCode !== 402) return false;
  const responseBody = Buffer.isBuffer(response)
    ? response.toString("utf8")
    : typeof response === "string"
      ? response
      : response != null
        ? JSON.stringify(response)
        : "";
  const body = [responseBody, error].filter(Boolean).join(" ");
  // generateAssistantResponse says reason "MONTHLY_REQUEST_COUNT";
  // CreateResponse says code "kiro:monthly_request_count".
  return /MONTHLY_REQUEST_COUNT|OVERAGE_REQUEST_LIMIT_EXCEEDED|\bAPI key budget exhausted\b/i.test(body);
}

function orderAccountsForRequest(accounts: AccountRecord[]): AccountRecord[] {
  // Shuffle first so accounts with equal priority are tried in random order.
  const shuffled = [...accounts];
  for (let index = shuffled.length - 1; index > 0; index -= 1) {
    const other = Math.floor(Math.random() * (index + 1));
    [shuffled[index], shuffled[other]] = [shuffled[other], shuffled[index]];
  }
  return shuffled.sort((a, b) => a.priority - b.priority);
}

function stableUuidFromString(value: string): string {
  const hex = createHash("sha256").update(value).digest("hex");
  const version = `5${hex.slice(13, 16)}`;
  const variant = `${((parseInt(hex[16], 16) & 0x3) | 0x8).toString(16)}${hex.slice(17, 20)}`;
  return [
    hex.slice(0, 8),
    hex.slice(8, 12),
    version,
    variant,
    hex.slice(20, 32),
  ].join("-");
}

function withCacheMetadata(request: MessagesRequest): MessagesRequest {
  const existing = request.metadata?.user_id;
  if (typeof existing === "string" && existing.trim()) return request;
  return {
    ...request,
    metadata: {
      ...request.metadata,
      user_id: `kiro_cache_default__session_${stableUuidFromString("kiro-cache:anonymous")}`,
    },
  };
}

function applyModelMapping(
  request: MessagesRequest,
  credentials: KiroCredentials,
): MessagesRequest {
  const cloned = { ...request };
  if (
    !credentials.modelMapping ||
    typeof cloned.model !== "string" ||
    cloned.model.startsWith("!")
  )
    return cloned;
  let mapped = credentials.modelMapping[cloned.model];
  if (!mapped) {
    for (const [pattern, replacement] of Object.entries(
      credentials.modelMapping,
    )) {
      try {
        const regex = new RegExp(`^${pattern}$`);
        if (regex.test(cloned.model)) {
          mapped = cloned.model.replace(regex, replacement);
          break;
        }
      } catch {
        // Ignore malformed local mapping entries.
      }
    }
  }
  if (mapped) cloned.model = mapped;
  return cloned;
}

class AccountRateLimiter {
  private readonly buckets = new Map<
    number,
    { tokens: number; lastRefilled: number }
  >();

  consume(accountId: number, requestsPerMinute: number): boolean {
    const now = Date.now();
    const current = this.buckets.get(accountId) || {
      tokens: requestsPerMinute,
      lastRefilled: now,
    };
    const elapsed = Math.max(0, now - current.lastRefilled);
    current.tokens = Math.min(
      requestsPerMinute,
      current.tokens + elapsed * (requestsPerMinute / 60000),
    );
    current.lastRefilled = now;
    if (current.tokens < 1) {
      this.buckets.set(accountId, current);
      return false;
    }
    current.tokens -= 1;
    this.buckets.set(accountId, current);
    return true;
  }
}

export class KiroAccountPool {
  private readonly handler: KiroApiProviderHandler;
  private readonly rateLimiter = new AccountRateLimiter();
  private readonly modelApis = new ModelApiSelector();
  private readonly modelLists = new AccountCache<ModelCatalog>(
    "model list",
    MODEL_LIST_TTL_MS,
    MODEL_LIST_RETRY_MS,
  );

  constructor(
    private readonly accounts: AccountRepository,
    private readonly proxies: ProxyRepository,
    private readonly tokens: TokenManager,
    private readonly usage: UsageRepository,
  ) {
    this.handler = new KiroApiProviderHandler(
      new CacheSimulator(new SqliteCacheStore(accounts.database)),
      new SqliteReasoningReplayStore(accounts.database),
    );
  }

  private stickyGet(key: string): number | null {
    const now = Date.now();
    this.accounts.database.connection
      .prepare("DELETE FROM sticky_routes WHERE expiresAtMs <= ?")
      .run(now);
    const row = this.accounts.database.connection
      .prepare(
        "SELECT accountId FROM sticky_routes WHERE key = ? AND expiresAtMs > ?",
      )
      .get(key, now) as { accountId: number } | undefined;
    return row?.accountId ?? null;
  }

  private stickySet(key: string, accountId: number): void {
    this.accounts.database.connection
      .prepare(
        `
      INSERT INTO sticky_routes(key, accountId, expiresAtMs) VALUES (?, ?, ?)
      ON CONFLICT(key) DO UPDATE SET accountId = excluded.accountId, expiresAtMs = excluded.expiresAtMs
    `,
      )
      .run(key, accountId, Date.now() + STICKINESS_TTL_MS);
  }

  private stickyClear(key: string, accountId?: number): void {
    if (accountId === undefined) {
      this.accounts.database.connection
        .prepare("DELETE FROM sticky_routes WHERE key = ?")
        .run(key);
    } else {
      this.accounts.database.connection
        .prepare("DELETE FROM sticky_routes WHERE key = ? AND accountId = ?")
        .run(key, accountId);
    }
  }

  /**
   * Session affinity: reuse the account this session used last time if it's
   * still a candidate; otherwise take the next account in order and remember
   * it for the session.
   */
  private selectAccount(
    available: AccountRecord[],
    stickyKey: string,
  ): { account: AccountRecord; reason: "only" | "sticky" | "new"; stickyWas: number | null } {
    const sticky = this.stickyGet(stickyKey);
    if (available.length === 1) return { account: available[0], reason: "only", stickyWas: sticky };
    const match = available.find((account) => account.id === sticky);
    if (match) {
      this.stickySet(stickyKey, match.id); // refresh the 7-day expiry
      return { account: match, reason: "sticky", stickyWas: sticky };
    }
    const selected = available[0];
    this.stickySet(stickyKey, selected.id);
    return { account: selected, reason: "new", stickyWas: sticky };
  }

  async call(
    originalRequest: MessagesRequest,
    options: AttemptOptions = {},
  ): Promise<PoolResult> {
    const label = rewriteAgentLabelRequest(
      originalRequest,
      options.requestHeaders?.["user-agent"],
    );
    if (label)
      routeLog("agent-label", {
        session: shortSession(originalRequest.metadata?.user_id),
        from: label.fromModel,
        messages: label.fromMessages,
        to: label.request.model,
        noteChars: label.noteChars,
      });
    const request = withCacheMetadata(
      structuredClone(label?.request ?? originalRequest),
    );
    const allAccounts = this.accounts.listEnabled();
    if (!allAccounts.length) {
      return {
        success: false,
        statusCode: 503,
        error: "No enabled Kiro account available in the pool",
        response: {
          type: "error",
          error: {
            type: "provider_unavailable",
            message: "No enabled Kiro account available in the pool",
          },
        },
      };
    }

    const ordered = orderAccountsForRequest(allAccounts);
    // Keyed on the session only, so one session stays on one account across
    // models (e.g. its Opus and Haiku requests).
    const userId = String(request.metadata?.user_id ?? "");
    const stickyKey = `kiro:session:${extractSessionId(userId) || userId}`;
    const excluded = new Set<number>();
    let lastResult: PoolResult | null = null;
    // A rate limit is the one failure that says an account will serve again
    // shortly. When every account fails, it is the answer the client gets
    // (and Claude Code retries a 429 on its own), not whichever came last: a
    // spent quota on the last account doesn't mean the pool is out.
    let rateLimited: PoolResult | null = null;
    const session = shortSession(request.metadata?.user_id);
    const requestStarted = Date.now();
    let attempt = 0;

    while (excluded.size < ordered.length) {
      if (options.abortSignal?.aborted)
        return (
          lastResult || {
            success: false,
            statusCode: 499,
            error: "Request canceled",
          }
        );
      const available = ordered.filter((account) => !excluded.has(account.id));
      if (!available.length) break;
      const choice = this.selectAccount(available, stickyKey);
      const account = choice.account;
      attempt += 1;
      routeLog("select", {
        session,
        model: request.model,
        stream: Boolean(request.stream),
        attempt,
        account: account.id,
        reason: choice.reason,
        stickyWas: choice.stickyWas,
        candidates: available.map((a) => a.id),
      });
      const credentials = normalizeKiroExtraConfigAliases(
        parseCredentials(account),
      );
      const rpm = credentials.rateLimit?.requestsPerMinute;
      if (rpm && !this.rateLimiter.consume(account.id, rpm)) {
        routeLog("skip", { session, account: account.id, why: "rate limit", rpm });
        excluded.add(account.id);
        this.stickyClear(stickyKey, account.id);
        continue;
      }
      excluded.add(account.id);

      const result = await this.callSingle(account, request, options);
      routeLog("result", {
        session,
        account: account.id,
        attempt,
        status: result.statusCode,
        ok: Boolean(result.success),
        ...(result.api ? { api: result.api } : {}),
        ...(result.effort ? { effort: result.effort } : {}),
        ms: Date.now() - requestStarted,
        ...(result.success ? {} : { error: String(result.error || "").slice(0, 200) }),
      });
      if (options.abortSignal?.aborted || result.statusCode === 499)
        return result;
      if (result.success || result.streamed) return result;
      lastResult = result;
      if (result.statusCode === 429) rateLimited = result;
      if (result.isUnrecoverable) return result;

      if (shouldAutoDisableCredential(result)) {
        let retryResult = result;
        for (
          let attempt = 0;
          attempt < AUTO_DISABLE_RETRY_COUNT && !retryResult.success;
          attempt += 1
        ) {
          if (options.abortSignal?.aborted || retryResult.isUnrecoverable)
            break;
          await sleep(AUTO_DISABLE_RETRY_DELAY_MS);
          retryResult = await this.callSingle(account, request, options);
        }
        if (options.abortSignal?.aborted || retryResult.statusCode === 499)
          return retryResult;
        if (retryResult.success || retryResult.streamed) return retryResult;
        lastResult = retryResult;
        if (retryResult.isUnrecoverable) return retryResult;
        if (
          shouldAutoDisableCredential(retryResult) &&
          credentials.disableAutoDisable !== true
        ) {
          this.accounts.update(account.id, {
            autoDisabled: true,
            disabledReason: `HTTP ${retryResult.statusCode}: ${retryResult.error || "authentication failed"}`,
          });
        }
      } else if (
        isQuotaExhausted(result.statusCode, result.response, result.error) &&
        credentials.disableAutoDisable !== true
      ) {
        this.accounts.update(account.id, {
          autoDisabled: true,
          disabledReason: "Kiro quota or budget exhausted (402)",
        });
      }
      this.stickyClear(stickyKey, account.id);
      routeLog("failover", { session, from: account.id, status: lastResult?.statusCode, remaining: ordered.length - excluded.size });
    }

    const reported = rateLimited ?? lastResult;
    routeLog("exhausted", { session, model: request.model, tried: [...excluded], status: reported?.statusCode });
    return (
      reported || {
        success: false,
        statusCode: 500,
        error: "No Kiro account in the pool could fulfill the request",
      }
    );
  }

  async testAccount(
    id: number,
    modelOverride?: string,
  ): Promise<PoolResult & { responseContent?: string }> {
    const account = this.accounts.get(id);
    if (!account)
      return { success: false, statusCode: 404, error: "Account not found" };
    const requestedModel = modelOverride?.trim();
    const model = requestedModel
      ? requestedModel.startsWith("!")
        ? requestedModel
        : `!${requestedModel}`
      : ACCOUNT_TEST_MODEL;
    const result = await this.callSingle(
      account,
      {
        model,
        messages: [
          {
            role: "user",
            content: [
              {
                type: "text",
                text: "Please reply with exactly: test successful",
              },
            ],
          },
        ],
        system: [
          {
            text: "You are Claude Code, Anthropic's official CLI for Claude.",
            cache_control: { type: "ephemeral" },
          },
        ],
        tools: [],
        temperature: 1,
        max_tokens: 10,
        stream: false,
      } as MessagesRequest,
      {},
    );
    if (!result.success) return result;
    const response = result.response as any;
    const content =
      response?.type === "message" && Array.isArray(response.content)
        ? response.content.find(
            (block: any) =>
              block.type === "text" && typeof block.text === "string",
          )?.text || ""
        : "";
    if (result.statusCode !== 200 || !content) {
      return { ...result, success: false, error: "Invalid response format" };
    }
    return { ...result, responseContent: content };
  }

  private async callSingle(
    accountRecord: AccountRecord,
    originalRequest: MessagesRequest,
    options: AttemptOptions,
  ): Promise<PoolResult> {
    const startedAt = Date.now();
    let account = accountRecord;
    let modifiedRequest: KiroRequest | undefined;
    let upstreamStatus: number | undefined;
    let upstreamHeaders: Record<string, unknown> = {};
    let api: KiroModelApi | undefined;
    let effort: string | undefined;
    try {
      account = await this.tokens.ensureAccountToken(accountRecord);
      const credentials = normalizeKiroExtraConfigAliases(
        parseCredentials(account),
      );
      const runtimeCredentials: ProviderExtraConfig = { ...credentials };
      const proxy = this.proxies.get(account.proxyId);

      if (hasWebSearchTool(originalRequest)) {
        const mcpConfig: McpShimConfig = {
          region: credentials.region || "us-east-1",
          runtimeRegion: credentials.runtimeRegion,
          profileArn: credentials.profileArn,
          profile_arn: credentials.profile_arn,
          kiroApiKey: credentials.kiroApiKey,
          accessToken: account.accessToken || undefined,
          refreshToken: credentials.refreshToken,
          clientIdHash: credentials.clientIdHash,
          authMethod: credentials.authMethod,
          provider: credentials.provider,
          proxy,
        };
        const result = await handleWebSearchRequest(originalRequest, mcpConfig);
        const poolResult = {
          success: true,
          statusCode: 200,
          response: result.body,
          responseHeaders: result.headers,
          accountId: account.id,
        };
        this.logAttempt(
          account.id,
          originalRequest.model,
          poolResult,
          startedAt,
        );
        return poolResult;
      }

      const mappedRequest = applyModelMapping(originalRequest, credentials);
      const httpsAgent = buildAgentFromProxy(proxy || undefined);
      const models = await this.modelCatalog(account, runtimeCredentials, httpsAgent);
      modifiedRequest = this.handler.transformRequestBody(
        mappedRequest,
        runtimeCredentials,
        (modelId) => controlsForModel(models, modelId),
      );
      effort = fieldEffort(modifiedRequest.additionalModelRequestFields);
      if (!models && modifiedRequest.additionalModelRequestFields) {
        routeLog("model-controls-fallback", {
          accountId: account.id,
          model: modifiedRequest.conversationState.currentMessage.userInputMessage.modelId,
          effort,
        });
      }
      api = await this.selectModelApi(
        account,
        runtimeCredentials,
        modifiedRequest.profileArn,
        httpsAgent,
        options.abortSignal,
      );
      let url: string;
      let headers: Record<string, string>;
      let body: unknown;
      if (api === "createResponse") {
        url = `${config.upstreamBaseUrl || getKiroServiceBaseUrl(credentials)}/v1/responses`;
        headers = createResponseHeaders(
          account.accessToken!,
          kiroIdeIdentity(runtimeCredentials),
          modifiedRequest.profileArn,
          kiroTokenType(runtimeCredentials),
        );
        body = toCreateResponseRequest(modifiedRequest);
      } else {
        url = `${config.upstreamBaseUrl || getKiroRuntimeBaseUrl(credentials)}/generateAssistantResponse`;
        headers = this.handler.buildHeaders(
          account.accessToken!,
          runtimeCredentials,
        );
        body = modifiedRequest;
      }
      const anthropicBeta = options.requestHeaders?.["anthropic-beta"];
      if (anthropicBeta) headers["anthropic-beta"] = String(anthropicBeta);
      if (runtimeCredentials.deleteAnthropicBetaHeader)
        delete headers["anthropic-beta"];
      const usageSnapshot = await this.handler.beginUsage(originalRequest);
      const response = await axios({
        method: "POST",
        url,
        headers,
        data: body,
        timeout: config.requestTimeoutMs,
        validateStatus: () => true,
        responseType: "stream",
        httpsAgent,
        ...(httpsAgent ? { proxy: false as const } : {}),
        signal: options.abortSignal,
      });
      const success = response.status >= 200 && response.status < 300;
      upstreamStatus = response.status;
      upstreamHeaders = response.headers;
      const publicHeaders = {
        ...(response.headers || {}),
        "content-type": "text/event-stream; charset=utf-8",
      };
      let ttftMs: number | undefined;

      if (success && originalRequest.stream && options.sink) {
        try {
          await options.sink.onHeaders?.(response.status, publicHeaders);
          const streamed = await this.handler.streamResponse(
            response.data,
            originalRequest,
            modifiedRequest,
            {
              onChunk: async (chunk: string) => {
                if (options.abortSignal?.aborted)
                  throw new Error("Request canceled");
                // TTFT is the first content, not message_start or a ping.
                if (
                  ttftMs === undefined &&
                  chunk.startsWith("event: content_block_delta")
                )
                  ttftMs = Date.now() - startedAt;
                await options.sink!.onChunk(chunk);
              },
            },
            api,
            usageSnapshot,
          );
          const poolResult = {
            success: true,
            statusCode: response.status,
            streamed: true,
            responseHeaders: { ...publicHeaders, ...streamed.internalHeaders },
            accountId: account.id,
            api,
            effort,
          };
          this.logAttempt(
            account.id,
            originalRequest.model,
            poolResult,
            startedAt,
            streamed.internalHeaders,
            ttftMs,
          );
          return poolResult;
        } catch (error) {
          if (options.abortSignal?.aborted)
            return {
              success: false,
              statusCode: 499,
              error: "Request canceled",
              accountId: account.id,
              api,
              effort,
            };
          // Headers are already sent, so the status can't change. End the
          // stream with an SSE error event so the client sees a failure
          // instead of a reply that just stops.
          const upstreamError = error instanceof KiroUpstreamError ? error : null;
          const failure = upstreamError ? this.describeUpstreamError(
            upstreamError, originalRequest, modifiedRequest, account.id, upstreamStatus, upstreamHeaders, api,
          ) : undefined;
          const message = failure?.body.error.message ?? (error as Error).message;
          await Promise.resolve(
            options.sink.onChunk(
              `event: error\ndata: ${JSON.stringify(
                failure?.body ?? {
                  type: "error",
                  error: {
                    type:
                      error instanceof KiroTruncatedError
                        ? "overloaded_error"
                        : "api_error",
                    message,
                  },
                },
              )}\n\n`,
            ),
          ).catch(() => {});
          const poolResult = {
            success: false,
            statusCode:
              upstreamError?.statusCode ??
              (error instanceof KiroTruncatedError ? 502 : response.status),
            streamed: true,
            responseHeaders: publicHeaders,
            response: failure?.body,
            error: `Stream read failed after partial response: ${message}`,
            credentialError: upstreamError ? false : undefined,
            accountId: account.id,
            api,
            effort,
          };
          this.logAttempt(
            account.id,
            originalRequest.model,
            poolResult,
            startedAt,
            undefined,
            ttftMs,
          );
          return poolResult;
        }
      }

      const chunks: Buffer[] = [];
      for await (const chunk of response.data as AsyncIterable<Buffer>) {
        if (options.abortSignal?.aborted) throw new Error("Request canceled");
        if (ttftMs === undefined) ttftMs = Date.now() - startedAt;
        chunks.push(Buffer.from(chunk));
      }
      const responseData = Buffer.concat(chunks);
      const transformed = await this.handler.transformResponseBody(
        response.status,
        responseData,
        originalRequest,
        modifiedRequest,
        api,
        usageSnapshot,
      );
      if (!success) throw KiroUpstreamError.fromHttp(response.status, transformed.body);
      const responseHeaders = {
        ...(response.headers || {}),
        ...(transformed.headers || {}),
      };
      const poolResult: PoolResult = {
        success: true,
        statusCode: response.status,
        response: transformed.body,
        responseHeaders,
        accountId: account.id,
        api,
        effort,
      };
      this.logAttempt(
        account.id,
        originalRequest.model,
        poolResult,
        startedAt,
        responseHeaders,
        ttftMs,
      );
      return poolResult;
    } catch (error) {
      if (
        options.abortSignal?.aborted ||
        (error as any)?.code === "ERR_CANCELED" ||
        (error as Error).message === "Request canceled"
      ) {
        return {
          success: false,
          statusCode: 499,
          error: "Request canceled",
          accountId: account.id,
        };
      }
      const axiosError = error as any;
      const response = axiosError.response?.data;
      const upstreamError = error instanceof KiroUpstreamError ? error : null;
      const failure = upstreamError ? this.describeUpstreamError(
        upstreamError, originalRequest, modifiedRequest, account.id, upstreamStatus, upstreamHeaders, api,
      ) : undefined;
      const message = failure?.body.error.message ?? (error as Error).message;
      const unrecoverableReason = getKiroUnrecoverableErrorReason(
        upstreamError?.statusCode ?? axiosError.response?.status,
        failure?.body ?? response,
        message,
      );
      const poolResult: PoolResult = {
        success: false,
        statusCode:
          upstreamError?.statusCode ??
          (error instanceof KiroTruncatedError
            ? 502
            : axiosError.response?.status || 500),
        response: failure?.body ?? response,
        responseHeaders: failure?.headers,
        error: message,
        isUnrecoverable: unrecoverableReason !== undefined,
        unrecoverableReason,
        credentialError: upstreamError && upstreamError.source !== "http" ? false : undefined,
        accountId: account.id,
        api,
        effort,
      };
      this.logAttempt(account.id, originalRequest.model, poolResult, startedAt);
      return poolResult;
    }
  }

  // Keep a failed read distinct from a valid list without usable fields.
  // AccountCache retains the last complete list on refresh failure.
  private modelCatalog(
    account: AccountRecord,
    credentials: ProviderExtraConfig,
    httpsAgent: ReturnType<typeof buildAgentFromProxy>,
  ): Promise<ModelCatalog | undefined> {
    const profileArn = getEffectiveProfileArn(credentials);
    const identity = createHash("sha256")
      .update(`${account.accessToken}\0${profileArn ?? ""}`)
      .digest("hex");
    return this.modelLists.get(account.id, identity, async () => {
      const catalog: ModelCatalog = new Map();
      // Requests share this read, so no single request's cancellation ends it.
      const signal = AbortSignal.timeout(MODEL_LIST_TIMEOUT_MS);
      let nextToken: string | undefined;
      for (let page = 0; page < MODEL_LIST_MAX_PAGES; page++) {
        const response = await axios.get(
          `${config.upstreamBaseUrl || getKiroRuntimeBaseUrl(credentials)}/ListAvailableModels`,
          {
            params: {
              origin: "AI_EDITOR",
              ...(profileArn ? { profileArn } : {}),
              ...(nextToken ? { nextToken } : {}),
            },
            headers: buildHeaders(account.accessToken!, credentials, "usageLimits"),
            validateStatus: () => true,
            httpsAgent,
            ...(httpsAgent ? { proxy: false as const } : {}),
            signal,
          },
        );
        if (response.status !== 200)
          throw new Error(`ListAvailableModels returned HTTP ${response.status}`);
        if (!Array.isArray(response.data?.models))
          throw new Error("ListAvailableModels returned an invalid page");
        addModels(catalog, response.data.models);
        nextToken = response.data?.nextToken || undefined;
        if (!nextToken) break;
      }
      if (nextToken) throw new Error("ListAvailableModels exceeded the page limit");
      return catalog;
    });
  }

  // The chat API Kiro assigned the account: CreateResponse for accounts in
  // the IDE's create_response_api experiment, else generateAssistantResponse.
  // An unreadable configuration leaves the account on generateAssistantResponse.
  private selectModelApi(
    account: AccountRecord,
    credentials: ProviderExtraConfig,
    profileArn: string | undefined,
    httpsAgent: ReturnType<typeof buildAgentFromProxy>,
    signal: AbortSignal | undefined,
  ): Promise<KiroModelApi> {
    const identity = createHash("sha256")
      .update(`${account.accessToken}\0${profileArn ?? ""}`)
      .digest("hex");
    return this.modelApis.select(account.id, identity, async () => {
      const timeout = AbortSignal.timeout(FEATURE_CONFIG_TIMEOUT_MS);
      const response = await axios.get(
        `${config.upstreamBaseUrl || getKiroServiceBaseUrl(credentials)}/featureConfiguration`,
        {
          params: featureConfigQuery(kiroIdeIdentity(credentials).kiroVersion),
          headers: featureConfigHeaders(
            account.accessToken!,
            kiroIdeIdentity(credentials),
            profileArn,
            kiroTokenType(credentials),
          ),
          validateStatus: () => true,
          httpsAgent,
          ...(httpsAgent ? { proxy: false as const } : {}),
          signal: signal ? AbortSignal.any([signal, timeout]) : timeout,
        },
      );
      if (response.status !== 200)
        throw new Error(`featureConfiguration returned HTTP ${response.status}`);
      return parseFeatureConfiguration(response.data);
    });
  }

  private describeUpstreamError(
    error: KiroUpstreamError,
    request: MessagesRequest,
    upstream: KiroRequest | undefined,
    accountId: number,
    status: number | undefined,
    headers: Record<string, unknown>,
    api: KiroModelApi | undefined,
  ) {
    const requestId = ["x-amzn-requestid", "x-amzn-request-id", "x-amz-request-id", "x-request-id", "request-id"]
      .map((key) => headers[key])
      .find((value): value is string => typeof value === "string" && value.length > 0);
    const diagnostics: KiroErrorDiagnostics = {
      id: randomUUID(),
      source: error.source,
      code: error.code,
      upstream_api: api,
      upstream_status: status,
      upstream_request_id: requestId,
      message_type: error.upstream?.messageType,
      event_type: error.upstream?.eventType,
      payload: error.upstream?.payload,
      account_id: accountId,
      requested_model: request.model,
      upstream_model: upstream?.conversationState.currentMessage.userInputMessage.modelId,
      conversation_id: upstream?.conversationState.conversationId,
    };
    if (upstream) {
      try {
        diagnostics.replay = this.handler.getReplayDiagnostics(request, upstream);
      } catch {
        // Diagnostic collection must never replace the original provider error.
      }
    }
    const body = kiroErrorResponse(error, diagnostics);
    console.error(`[kiro-error] ${JSON.stringify({
      time: new Date().toISOString(),
      client_status: error.statusCode,
      original_message: error.message,
      ...diagnostics,
    })}`);
    return {
      body,
      headers: {
        "content-type": "application/json",
        "x-kiro-diagnostic-id": diagnostics.id,
        ...(requestId ? { "x-kiro-upstream-request-id": requestId } : {}),
        ...(status !== undefined ? { "x-kiro-upstream-status": String(status) } : {}),
      },
    };
  }

  private logAttempt(
    accountId: number,
    model: string,
    result: PoolResult,
    startedAt: number,
    headers: Record<string, unknown> = result.responseHeaders || {},
    ttftMs?: number,
  ): void {
    this.accounts.markUsed(accountId);
    this.usage.record({
      tokenSource: tokenSource(headers["x-kiro-token-source"]),
      accountId,
      model,
      success: result.success,
      statusCode: result.statusCode,
      latencyMs: Date.now() - startedAt,
      ttftMs,
      inputTokens: numberHeader(headers, "x-usage-input-tokens"),
      outputTokens: numberHeader(headers, "x-usage-output-tokens"),
      cacheReadInputTokens: numberHeader(
        headers,
        "x-usage-cache-read-input-tokens",
      ),
      cacheCreationInputTokens: numberHeader(
        headers,
        "x-usage-cache-creation-input-tokens",
      ),
      inputCostUsd: numberHeader(headers, "x-cost-input-usd"),
      outputCostUsd: numberHeader(headers, "x-cost-output-usd"),
      cacheReadCostUsd: numberHeader(headers, "x-cost-cache-read-usd"),
      cacheCreationCostUsd: numberHeader(headers, "x-cost-cache-creation-usd"),
      costUsd: numberHeader(headers, "x-cost-usd"),
      kiroCredits: numberHeader(headers, "x-kiro-credit-consumption"),
    });
  }
}

function numberHeader(headers: Record<string, unknown>, name: string): number {
  const value = Number(headers[name]);
  return Number.isFinite(value) ? value : 0;
}
