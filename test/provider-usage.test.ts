import assert from "node:assert/strict";
import test from "node:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { AppDatabase } from "../src/db.ts";
import { SqliteCacheStore } from "../src/kiro/sqlite-cache.ts";
import { UsageRepository } from "../src/usage/repository.ts";
import { CacheSimulator, InMemoryCacheStore, MockClock } from "../src/kiro/cache-simulation.ts";
import Handler, { KiroTruncatedError } from "../src/kiro/handler.ts";
import { metadataUsage, responseUsage } from "../src/kiro/provider-usage.ts";
import { convertRequest } from "../src/kiro/converter.ts";
import { parseEventPayload } from "../src/kiro/parser.ts";
import type { MessagesRequest } from "../src/kiro/types.ts";
import { eventFrame } from "./helpers.ts";

const request: MessagesRequest = {
  model: "claude-opus-5-5",
  messages: [{ role: "user", content: "hello" }],
};
const frame = (type: string, data: unknown) =>
  eventFrame(data, [{ name: ":event-type", value: type }]);
const charge = frame("meteringEvent", { usage: 0.125 });
const context = frame("contextUsageEvent", { contextUsagePercentage: 0.21 });
const message = frame("assistantResponseEvent", { content: "word" });
const meta = (tokenUsage: unknown) => frame("metadataEvent", { tokenUsage });
const counters = {
  uncachedInputTokens: 0,
  outputTokens: 17,
  cacheReadInputTokens: 100,
  cacheWriteInputTokens: 32,
};
const expected = {
  input_tokens: 0,
  output_tokens: 17,
  cache_read_input_tokens: 100,
  cache_creation_input_tokens: 32,
};

async function processReply(
  buf: Buffer,
  stream = false,
  api:
    | "generateAssistantResponse"
    | "createResponse" = "generateAssistantResponse",
  prompt: MessagesRequest = request,
) {
  const handler = new Handler();
  const req = { ...prompt, stream };
  const modified = convertRequest(req);
  if (!stream) {
    const result = await handler.transformResponseBody(
      200,
      buf,
      req,
      modified,
      api,
    );
    return { usage: (result.body as any).usage, headers: result.headers! };
  }
  async function* chunks() {
    for (let i = 0; i < buf.length; i += 7) yield buf.subarray(i, i + 7);
  }
  let body = "";
  const result = await handler.streamResponse(
    chunks(),
    req,
    modified,
    {
      onChunk: (chunk) => {
        body += chunk;
      },
    },
    api,
  );
  const events = body
    .split("\n")
    .filter((s) => s.startsWith("data: "))
    .map((s) => JSON.parse(s.slice(6)));
  const initial = events.find((e) => e.type === "message_start").message.usage;
  const last = events.find((e) => e.type === "message_delta");
  return { initial, usage: last.usage, headers: result.internalHeaders };
}

for (const stream of [false, true]) {
  const fmt = stream ? "SSE" : "JSON";
  test(
    fmt +
      " takes the last valid provider snapshot, including zero uncached input",
    async () => {
      const data = Buffer.concat([
        message,
        meta({ ...counters, outputTokens: 65 }),
        context,
        meta(counters),
        meta({ ...counters, cacheReadInputTokens: -1 }),
        charge,
      ]);
      const { usage, headers } = await processReply(data, stream);
      assert.deepEqual(usage, expected);
      assert.equal(headers["x-kiro-token-source"], "provider");
      assert.equal(headers["x-usage-input-tokens"], "0");
      assert.equal(headers["x-kiro-credit-consumption"], "0.125");
      assert.ok(
        Math.abs(
          +headers["x-cost-usd"] - (17 * 20 + 100 * 0.2 + 32 * 5) / 1e6,
        ) < 1e-10,
      );
    },
  );
  test(
    fmt + " counts cached and reasoning tokens only once for Responses",
    async () => {
      const event = {
        type: "response.completed",
        response: {
          usage: {
            input_tokens: 103,
            output_tokens: 17,
            total_tokens: 120,
            input_tokens_details: { cached_tokens: 100 },
            output_tokens_details: { reasoning_tokens: 15 },
            "kiro:context_usage_percentage": 99,
            "kiro:credits": { value: 0.1 },
          },
        },
      };
      const data = Buffer.from("data: " + JSON.stringify(event) + "\n\n");
      const { usage, headers } = await processReply(
        data,
        stream,
        "createResponse",
      );
      assert.equal(headers["x-kiro-token-source"], "provider");
      assert.deepEqual(usage, {
        ...expected,
        input_tokens: 3,
        cache_creation_input_tokens: 0,
      });
      assert.equal(headers["x-kiro-credit-consumption"], "0.1");
    },
  );
}
test("metadata cannot turn a refusal or a truncated stream into success", async () => {
  const payload = Buffer.from(
    JSON.stringify({ stopReason: "CONTENT_FILTERED", tokenUsage: counters }),
  );
  assert.equal(
    parseEventPayload(payload, new Map([[":event-type", "metadataEvent"]]))
      ?.type,
    "refusal",
  );
  await assert.rejects(
    processReply(Buffer.concat([message, meta(counters)])),
    KiroTruncatedError,
  );
});
test("incomplete, inconsistent and invalid counters stay untrusted", () => {
  for (const value of [
    NaN,
    -1,
    1.25,
    "12",
    null,
    Infinity,
    Number.MAX_SAFE_INTEGER,
  ]) {
    assert.equal(
      metadataUsage({ ...counters, outputTokens: value }),
      undefined,
    );
  }
  assert.equal(metadataUsage({ outputTokens: 10 }), undefined);
  assert.equal(
    metadataUsage({ uncachedInputTokens: 0, outputTokens: 0 }),
    undefined,
  );
  assert.equal(
    responseUsage({ input_tokens: 10, output_tokens: 5, total_tokens: 11 }),
    undefined,
  );
  assert.equal(
    responseUsage({
      input_tokens: 3,
      output_tokens: 1,
      input_tokens_details: { cached_tokens: 4 },
    }),
    undefined,
  );
  assert.equal(
    responseUsage({ "kiro:context_usage_percentage": 0.2 }),
    undefined,
  );
});
test("absent system and tools introduce no cache writes, with and without a context total", async () => {
  for (const ctx of [true, false]) {
    const { usage, headers } = await processReply(
      Buffer.concat([message, ...(ctx ? [context] : []), charge]),
    );
    assert.equal(headers["x-kiro-token-source"], ctx ? "context" : "local");
    assert.equal(usage.cache_creation_input_tokens, 0);
    assert.equal(usage.cache_read_input_tokens, 0);
    if (ctx) assert.equal(usage.input_tokens + usage.output_tokens, 2100);
  }
});
test("context estimate never exceeds total when the text estimate is larger", async () => {
  const data = Buffer.concat([
    frame("assistantResponseEvent", { content: "test".repeat(2000) }),
    context,
    charge,
  ]);
  const { usage } = await processReply(data);
  assert.equal(usage.input_tokens + usage.output_tokens, 2100);
  assert.equal(usage.input_tokens, 1);
});
test("migration preserves historic cost and exposes provenance of new records", (t) => {
  const dir = mkdtempSync(join(tmpdir(), "test-token-source-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const file = join(dir, "test.db");
  const old = new AppDatabase(file);
  const row = {
    accountId: null,
    model: request.model,
    success: true,
    costUsd: 1.5,
  };
  new UsageRepository(old).record(row);
  old.connection.exec("ALTER TABLE request_logs DROP COLUMN tokenSource");
  old.close();
  const db = new AppDatabase(file);
  t.after(() => db.close());
  const usage = new UsageRepository(db);
  usage.record({ ...row, tokenSource: "provider" });
  const [current, previous] = usage.history({ limit: 10, offset: 0 });
  assert.equal(current.tokenSource, "provider");
  assert.equal(previous.tokenSource, null);
  assert.equal(previous.costUsd, 1.5);
});

const sessionRequest: MessagesRequest = {
  ...request,
  metadata: { user_id: JSON.stringify({ session_id: "11111111-2222-4333-8444-555555555555" }) },
};

test("a shorter or unchanged context does not charge a stale cache prefix", async () => {
  const handler = new Handler();
  const run = (req: MessagesRequest, ctx: Buffer) =>
    handler.transformResponseBody(
      200,
      Buffer.concat([message, ctx, charge]),
      req,
      convertRequest(req),
    );
  await run(sessionRequest, context);
  const followup: MessagesRequest = {
    ...sessionRequest,
    messages: [
      ...request.messages,
      { role: "assistant", content: "word" },
      { role: "user", content: "another" },
    ],
  };
  assert.equal((await handler.beginUsage(followup)).prefixTokens, 2100);
  for (const total of [1000, 2100]) {
    const result = await run(
      followup,
      frame("contextUsageEvent", { contextUsagePercentage: total / 10000 }),
    );
    assert.equal(result.headers?.["x-kiro-token-source"], "context");
    const usage = result.body["usage"] as Record<string, number>;
    assert.equal(usage.cache_read_input_tokens, 0);
    assert.ok(usage.input_tokens > 0 && usage.output_tokens > 0);
    assert.equal(Object.values(usage).reduce((a, b) => a + b, 0), total);
  }
});

test("provider counters preserve the cache breakdown when the user prompt is a hit", async () => {
  const { usage, headers } = await processReply(
    Buffer.concat([
      message,
      meta({
        uncachedInputTokens: 26,
        cacheReadInputTokens: 80,
        outputTokens: 2,
      }),
      charge,
    ]),
  );
  assert.deepEqual(usage, {
    input_tokens: 26,
    cache_creation_input_tokens: 0,
    cache_read_input_tokens: 80,
    output_tokens: 2,
  });
  assert.equal(headers["x-kiro-token-source"], "provider");
});

test("usage logging is opt-in and rejects untrusted model and payload strings", async (t) => {
  const prior = process.env.KIRO_LOG_TOKEN_USAGE;
  t.after(() => {
    if (prior === undefined) delete process.env.KIRO_LOG_TOKEN_USAGE;
    else process.env.KIRO_LOG_TOKEN_USAGE = prior;
  });
  const lines: string[] = [];
  t.mock.method(console, "info", (...args: string[]) => {
    if (args[0] === "[kiro-usage]") lines.push(args[1]);
  });
  delete process.env.KIRO_LOG_TOKEN_USAGE;
  const secret = "DO-NOT-LOG";
  const message = frame("assistantResponseEvent", { content: secret });
  const data = Buffer.concat([
    message,
    meta({ ...counters, outputTokens: secret }),
    context,
    charge,
  ]);
  await processReply(data);
  assert.equal(lines.length, 0);
  process.env.KIRO_LOG_TOKEN_USAGE = "1";
  const req = {
    ...request,
    messages: [{ role: "user" as const, content: secret }],
  };
  const upstream = convertRequest(req);
  upstream.conversationState.currentMessage.userInputMessage.modelId = secret;
  await new Handler().transformResponseBody(200, data, req, upstream);
  assert.equal(lines.length, 1);
  assert.ok(!lines[0].includes(secret));
  const record = JSON.parse(lines[0]);
  assert.equal(record.model, "other");
  assert.equal(record.provider, "rejected");
  assert.equal(record.rejected, 1);
  assert.equal(record.source, "context");
  assert.equal(record.context_tokens, 2100);
  assert.equal(record.credits, 0.125);

  const malformed = frame("meteringEvent", { usage: { text: secret } });
  await processReply(Buffer.concat([message, context, malformed]));
  assert.ok(!lines[1].includes(secret));
  assert.equal(JSON.parse(lines[1]).credits, null);
});

for (const stream of [true, false]) {
  test(
    "usage evidence records the actual wire path and final snapshot once, stream=" +
      stream,
    async (t) => {
      const prior = process.env.KIRO_LOG_TOKEN_USAGE;
      process.env.KIRO_LOG_TOKEN_USAGE = "1";
      t.after(() => {
        if (prior === undefined) delete process.env.KIRO_LOG_TOKEN_USAGE;
        else process.env.KIRO_LOG_TOKEN_USAGE = prior;
      });
      const lines: any[] = [];
      t.mock.method(console, "info", (...args: string[]) => {
        if (args[0] === "[kiro-usage]") lines.push(JSON.parse(args[1]));
      });
      const complete = (usage: object) =>
        Buffer.from(
          "data: " +
            JSON.stringify({
              type: "response.completed",
              response: { usage },
            }) +
            "\n\n",
        );
      const missing = {
        "kiro:credits": { value: 0.2 },
        "kiro:context_usage_percentage": 0.33,
      };
      await processReply(complete(missing), stream, "createResponse");
      await processReply(
        complete({ ...missing, input_tokens: 22, output_tokens: 80 }),
        stream,
        "createResponse",
      );
      await processReply(
        complete({ ...missing, input_tokens: 22 }),
        stream,
        "createResponse",
      );
      await processReply(Buffer.concat([message, context, charge]), stream);
      await processReply(
        Buffer.concat([
          message,
          meta({ ...counters, outputTokens: 8 }),
          meta(counters),
          meta({}),
          charge,
        ]),
        stream,
      );
      assert.equal(lines.length, 5);
      assert.ok(lines.every((r) => r.stream === stream));
      assert.deepEqual(
        lines.map((r) => r.provider),
        ["absent", "accepted", "rejected", "no-event", "accepted"],
      );
      assert.deepEqual(
        lines.map((r) => r.source),
        ["context", "provider", "context", "context", "provider"],
      );
      assert.equal(lines[0].api, "createResponse");
      assert.equal(lines[1].output_tokens, 80);
      assert.equal(lines[1].context_tokens, 3300);
      assert.equal(lines[4].api, "generateAssistantResponse");
      assert.equal(lines[4].usage_events, 3);
      assert.equal(lines[4].accepted, 2);
      assert.equal(lines[4].output_tokens, 17);
      assert.equal(lines[4].cache_read_input_tokens, 100);
    },
  );
}

for (const stream of [false, true]) {
  test((stream ? "stream" : "JSON") + " uses a dispatch-time prefix through a slow reply", async () => {
    const clock = new MockClock(0);
    const simulator = new CacheSimulator(new InMemoryCacheStore(clock));
    const handler = new Handler(simulator);
    const followup: MessagesRequest = {
      ...sessionRequest, stream,
      messages: [...request.messages, { role: "assistant", content: "word" }, { role: "user", content: "more" }],
    };
    const prefix = await handler.beginUsage(sessionRequest);
    await simulator.finish(prefix, 7554);
    const snapshot = await handler.beginUsage(followup);
    assert.equal(snapshot.prefixTokens, 7554);
    clock.advance(301533);
    const reply = Buffer.concat([message, frame("contextUsageEvent", { contextUsagePercentage: 4.0561 }), charge]);
    const converted = convertRequest(followup);
    let headers: Record<string, string>;
    if (stream) {
      async function* single() { yield reply; }
      const result = await handler.streamResponse(single(), followup, converted,
        { onChunk() {} }, "generateAssistantResponse", snapshot);
      headers = result.internalHeaders;
    } else {
      const result = await handler.transformResponseBody(200, reply, followup, converted,
        "generateAssistantResponse", snapshot);
      headers = result.headers!;
    }
    const prefixTotal = Number(headers["x-usage-cache-read-input-tokens"]) +
      Number(headers["x-usage-cache-creation-input-tokens"]);
    assert.equal(prefixTotal, 7554);
    assert.equal(Number(headers["x-usage-output-tokens"]) +
      Number(headers["x-usage-input-tokens"]) + prefixTotal, 40561);
  });
}

const cacheEnd = (text: string) => [{ type: "text", text, cache_control: { type: "ephemeral" } }];
const cachePrompt: MessagesRequest = {
  ...sessionRequest, messages: [{ role: "user", content: cacheEnd("first") }],
};
const nextPrompt: MessagesRequest = {
  ...sessionRequest, messages: [
    ...cachePrompt.messages, { role: "assistant", content: "answer" },
    { role: "user", content: cacheEnd("next") },
  ],
};
async function cachedReply(handler: Handler, req: MessagesRequest, total: number, out = "word") {
  const response = await handler.transformResponseBody(200, Buffer.concat([
    frame("assistantResponseEvent", { content: out }),
    frame("contextUsageEvent", { contextUsagePercentage: total / 10000 }), charge,
  ]), req, convertRequest(req));
  assert.equal(response.headers?.["x-kiro-token-source"], "context");
  const u = response.body["usage"] as Record<string, number>;
  assert.equal(Object.values(u).reduce((a, b) => a + b, 0), total);
  assert.ok(Object.values(u).every(n => Number.isSafeInteger(n) && n >= 0));
  return u;
}

test("explicit full-prompt caching reuses input even if a long answer leaves the context", async () => {
  const handler = new Handler();
  const first = await cachedReply(handler, cachePrompt, 5000, "long answer ".repeat(500));
  const previousInput = 5000 - first.output_tokens;
  assert.equal(first.cache_creation_input_tokens, previousInput);
  assert.equal(first.cache_read_input_tokens, 0);
  const next = await cachedReply(handler, nextPrompt, 4990);
  assert.equal(next.cache_read_input_tokens, previousInput);
  assert.equal(next.cache_creation_input_tokens, 4990 - previousInput - next.output_tokens);
  assert.equal(next.input_tokens, 0);
});

test("full-prompt cache respects tools, model, prefix, TTL and minimum size", async () => {
  const clock = new MockClock(0);
  const handler = new Handler(new CacheSimulator(new InMemoryCacheStore(clock)));
  const small = await cachedReply(handler, cachePrompt, 511);
  assert.equal(small.input_tokens, 511 - small.output_tokens);
  assert.equal(small.cache_creation_input_tokens, 0);
  assert.equal((await cachedReply(handler, nextPrompt, 3200)).cache_read_input_tokens, 0);
  await cachedReply(handler, cachePrompt, 2200);
  const tools = [{ name: "Read", description: "Read a file", input_schema: { type: "object" } }];
  const withTool = await cachedReply(handler, { ...nextPrompt, tools }, 3300);
  assert.equal(withTool.cache_read_input_tokens, 0);
  assert.equal((await cachedReply(handler, { ...nextPrompt, system: "other" }, 3300)).cache_read_input_tokens, 0);
  assert.equal((await cachedReply(handler, { ...nextPrompt, metadata: undefined }, 3300)).cache_read_input_tokens, 0);
  assert.equal((await cachedReply(handler, { ...nextPrompt, messages: [{ role: "user", content: cacheEnd("edited") }] }, 3500)).cache_read_input_tokens, 0);
  assert.equal((await cachedReply(handler, { ...nextPrompt, model: "claude-opus-4-6" }, 3400)).cache_read_input_tokens, 0);
  clock.advance(300001);
  assert.equal((await cachedReply(handler, nextPrompt, 3300)).cache_read_input_tokens, 0);
});

test("provider counts are authoritative even for explicitly cached Opus prompts", async () => {
  const handler = new Handler();
  await cachedReply(handler, cachePrompt, 2200);
  const response = await handler.transformResponseBody(200,
    Buffer.concat([message, context, meta(counters), charge]), nextPrompt, convertRequest(nextPrompt));
  assert.equal(response.headers?.["x-kiro-token-source"], "provider");
  assert.deepEqual(response.body["usage"], expected);
});

test("automatic caching bounds repeated reads by the input and expires them before dispatch", async () => {
  const clock = new MockClock(0);
  const handler = new Handler(new CacheSimulator(new InMemoryCacheStore(clock)));
  const automatic = { ...sessionRequest, cache_control: { type: "ephemeral", ttl: "5m" } };
  const first = await cachedReply(handler, automatic, 3500);
  const repeat = await cachedReply(handler, automatic, 3300);
  assert.ok(first.cache_creation_input_tokens > 3300);
  assert.equal(repeat.cache_read_input_tokens, 3300 - repeat.output_tokens);
  assert.equal(repeat.cache_creation_input_tokens, 0);
  clock.advance(300001);
  const cold = await cachedReply(handler, automatic, 3300);
  assert.equal(cold.cache_read_input_tokens, 0);
  assert.equal(cold.cache_creation_input_tokens, 3300 - cold.output_tokens);
});

test("cached inputs survive a database-backed handler change without storing message content", async () => {
  const db = new AppDatabase(":memory:");
  try {
    const create = () => new Handler(new CacheSimulator(new SqliteCacheStore(db)));
    const first = await cachedReply(create(), cachePrompt, 2200);
    const second = await cachedReply(create(), nextPrompt, 3400);
    assert.equal(second.cache_read_input_tokens, first.cache_creation_input_tokens);
    const keys = db.connection.prepare("SELECT key FROM cache_entries").all();
    assert.ok(keys.length > 0);
    assert.doesNotMatch(JSON.stringify(keys), /first|next/);
  } finally {
    db.close();
  }
});

test("moving a cache marker changes the cache split without changing the output estimate", async () => {
  const unmarked: MessagesRequest = {
    ...nextPrompt, messages: [...nextPrompt.messages.slice(0, -1), { role: "user", content: "next" }],
  };
  for (const first of [sessionRequest, cachePrompt]) {
    const marked = new Handler(), other = new Handler();
    await cachedReply(marked, first, 1900);
    await cachedReply(other, first, 1900);
    const history = [...first.messages, { role: "assistant", content: "word" }];
    const a = await cachedReply(marked, { ...nextPrompt, messages: [...history, nextPrompt.messages.at(-1)!] }, 4400);
    const b = await cachedReply(other, { ...unmarked, messages: [...history, unmarked.messages.at(-1)!] }, 4400);
    assert.equal(a.output_tokens, b.output_tokens);
    assert.equal(a.cache_read_input_tokens > 0, first === cachePrompt);
  }
});

test("streaming never bills the provisional prompt again for provider cache hits", async () => {
  const data = Buffer.concat([message, meta(counters), charge]);
  const { initial, usage } = await processReply(data, true);
  // Claude Code keeps the opening input count when the final count is zero.
  assert.equal(usage.input_tokens || initial.input_tokens, 0);
  assert.deepEqual(usage, expected);
});

test("fully cached Responses report the same usage in SSE and JSON", async () => {
  const data = Buffer.from("data: " + JSON.stringify({
    type: "response.completed",
    response: { usage: {
      "kiro:context_usage_percentage": 0.21,
      "kiro:credits": { value: 0.1 },
    } },
  }) + "\n\n");
  const reply = await processReply(data, true, "createResponse", cachePrompt);
  const json = await processReply(data, false, "createResponse", cachePrompt);
  assert.equal(reply.headers["x-kiro-token-source"], "context");
  assert.equal(reply.usage.input_tokens, 0);
  assert.ok(reply.usage.cache_creation_input_tokens > 0);
  assert.equal(reply.initial.input_tokens, 0);
  assert.equal(reply.initial.output_tokens, 0);
  assert.deepEqual(reply.usage, json.usage);
  assert.equal(reply.headers["x-cost-usd"], json.headers["x-cost-usd"]);
});
