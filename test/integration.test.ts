import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import http from "node:http";
import path from "node:path";
import { type AddressInfo } from "node:net";
import { AppDatabase } from "../src/db.ts";
import { createServerContext } from "../src/server.ts";
import { config } from "../src/config.ts";
import { claudeCodeLabelPrompt, eventFrame, successfulKiroStream } from "./helpers.ts";

async function listen(server: http.Server): Promise<string> {
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  return `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
}

async function jsonRequest(url: string, options?: RequestInit) {
  const response = await fetch(url, {
    ...options,
    headers: {
      "content-type": "application/json",
      ...(options?.headers || {}),
    },
  });
  return { response, body: await response.json() };
}

async function createHarness(t: test.TestContext) {
  const inferenceBodies: any[] = [];
  const inferenceHeaders: any[] = [];
  const upstream = http.createServer((req, res) => {
    if (req.method === "GET" && req.url?.startsWith("/getUsageLimits")) {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(
        JSON.stringify({
          subscriptionInfo: { subscriptionTitle: "Kiro Pro" },
          usageBreakdownList: [
            {
              currentUsage: 10,
              currentUsageWithPrecision: 10,
              usageLimit: 100,
              usageLimitWithPrecision: 100,
              nextDateReset: 1800000000,
            },
          ],
        }),
      );
      return;
    }
    if (req.method === "GET" && req.url?.startsWith("/ListAvailableModels")) {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ models: [] }));
      return;
    }
    if (req.method === "POST" && req.url === "/generateAssistantResponse") {
      let body = "";
      req.on("data", (chunk) => (body += chunk));
      req.on("end", () => {
        inferenceBodies.push(JSON.parse(body));
        inferenceHeaders.push(req.headers);
        if (req.headers.authorization === "Bearer kiro-error") {
          res.writeHead(403, { "content-type": "application/json" });
          res.end(JSON.stringify({ message: "Due to suspicious activity, Kiro has paused this account. See https://app.kiro.dev/account/usage" }));
          return;
        }
        if (req.headers.authorization === "Bearer rate-limited") {
          res.writeHead(429, { "content-type": "application/json" });
          res.end(JSON.stringify({ reason: "USER_REQUEST_RATE_EXCEEDED", message: "Too many requests, please wait before trying again." }));
          return;
        }
        if (req.headers.authorization === "Bearer bad-key") {
          res.writeHead(402, { "content-type": "application/json" });
          res.end(
            JSON.stringify({
              reason: "MONTHLY_REQUEST_COUNT",
              message: "Quota exhausted",
            }),
          );
          return;
        }
        res.writeHead(200, {
          "content-type": "application/vnd.amazon.eventstream",
        });
        if (req.headers.authorization === "Bearer kiro-truncates") {
          // Kiro closing the stream mid-reply: content but no meteringEvent.
          res.end(Buffer.concat([eventFrame({ content: "Half a repl" }), eventFrame({ contextUsagePercentage: 90 })]));
          return;
        }
        if (req.headers.authorization === "Bearer kiro-refusal") {
          res.end(eventFrame({
            stopDetails: {
              refusal: {
                explanation: "Your access to this model has been temporarily restricted due to excessive content refusals.",
              },
            },
            stopReason: "CONTENT_FILTERED",
          }, [{ name: ":event-type", value: "metadataEvent" }]));
          return;
        }
        res.end(successfulKiroStream("Hello from local Kiro", 0.25));
      });
      return;
    }
    res.writeHead(404).end();
  });
  const upstreamUrl = await listen(upstream);
  const previousUpstream = config.upstreamBaseUrl;
  config.upstreamBaseUrl = upstreamUrl;
  const database = new AppDatabase(":memory:");
  const appServer = http.createServer(createServerContext(database).app);
  const baseUrl = await listen(appServer);
  t.after(() => {
    config.upstreamBaseUrl = previousUpstream;
    upstream.closeAllConnections();
    upstream.close();
    appServer.closeAllConnections();
    appServer.close();
    database.close();
  });
  return { baseUrl, inferenceBodies, inferenceHeaders };
}

async function importAccount(baseUrl: string, key: string) {
  const { response, body } = await jsonRequest(
    `${baseUrl}/api/accounts/import`,
    {
      method: "POST",
      body: JSON.stringify({ text: key }),
    },
  );
  assert.equal(response.status, 200);
  assert.equal(body.created, 1);
  return body.accountIds[0];
}

async function sendMessage(
  baseUrl: string,
  model: string,
  headers: Record<string, string> = {},
) {
  return jsonRequest(`${baseUrl}/v1/messages`, {
    method: "POST",
    headers,
    body: JSON.stringify({
      model,
      messages: [{ role: "user", content: "hello" }],
    }),
  });
}

test("account management handles quota, usage, tests, and credential display", async (t) => {
  const { baseUrl, inferenceBodies } = await createHarness(t);
  const badId = await importAccount(baseUrl, "bad-key");
  const failed = await sendMessage(baseUrl, "claude-haiku-4.5");
  assert.equal(failed.response.status, 402);
  const disabled = await jsonRequest(`${baseUrl}/api/accounts`);
  assert.equal(disabled.body.accounts[0].autoDisabled, true);

  const goodId = await importAccount(baseUrl, "good-key");
  assert.notEqual(goodId, badId);
  const usage = await jsonRequest(`${baseUrl}/api/accounts/${goodId}/usage`, {
    method: "POST",
  });
  assert.equal(usage.body.statusInfo.remaining, 90);
  assert.equal(usage.body.statusInfo.subscriptionTitle, "Kiro Pro");
  const exported = await fetch(`${baseUrl}/metrics/prometheus`);
  assert.equal(exported.status, 200);
  assert.match(exported.headers.get("content-type") || "", /^text\/plain; version=0\.0\.4/);
  const exportedText = await exported.text();
  assert.match(exportedText, /^kiro_credits_remaining 180$/m);
  assert.match(exportedText, new RegExp(`kiro_account_credits_remaining\\{account_id="${goodId}"\\} 90`, "m"));

  const tested = await jsonRequest(`${baseUrl}/api/accounts/${goodId}/test`, {
    method: "POST",
    body: "{}",
  });
  assert.equal(tested.response.status, 200);
  assert.equal(tested.body.success, true);
  assert.equal(tested.body.responseContent, "Hello from local Kiro");
  assert.equal(
    inferenceBodies[1].conversationState.currentMessage.userInputMessage
      .modelId,
    "claude-haiku-5.5",
  );

  const listed = await jsonRequest(`${baseUrl}/api/accounts`);
  assert.equal(listed.body.accounts[0].maskedToken.includes("good-key"), false);
  const shown = await jsonRequest(`${baseUrl}/api/accounts/${goodId}`);
  assert.equal(shown.body.credentials.accessToken, "good-key");
  assert.equal(shown.body.usage.totalKiroCredits, 0.25);
});

test("messages and metrics preserve model mapping, headers, JSON, SSE, and aggregates", async (t) => {
  const { baseUrl, inferenceBodies, inferenceHeaders } = await createHarness(t);
  await importAccount(baseUrl, "good-key");
  const wildcard = await sendMessage(baseUrl, "claude-*", {
    "anthropic-beta": "tools-2024-05-16",
  });
  assert.equal(wildcard.response.status, 200);
  // No silent rewrite to another model: the requested name goes to Kiro.
  assert.equal(
    inferenceBodies[0].conversationState.currentMessage.userInputMessage
      .modelId,
    "claude-*",
  );
  assert.equal(inferenceHeaders[0]["anthropic-beta"], "tools-2024-05-16");

  const message = await sendMessage(baseUrl, "claude-sonnet-4.5");
  assert.equal(message.response.status, 200);
  assert.equal(message.body.type, "message");
  assert.equal(message.body.content[0].text, "Hello from local Kiro");
  assert.ok(message.body.usage.output_tokens > 0);

  const sse = await fetch(`${baseUrl}/v1/messages`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({
      model: "claude-sonnet-4.5",
      stream: true,
      messages: [{ role: "user", content: "hello again" }],
    }),
  });
  assert.equal(sse.status, 200);
  const sseText = await sse.text();
  assert.match(sseText, /event: message_start/);
  assert.match(sseText, /Hello from local Kiro/);
  assert.match(sseText, /event: message_stop/);

  const accountId = (await jsonRequest(`${baseUrl}/api/accounts`)).body
    .accounts[0].id;
  const shown = await jsonRequest(`${baseUrl}/api/accounts/${accountId}`);
  assert.equal(shown.body.usage.totalKiroCredits, 0.75);

  const end = Date.now();
  const query = `startTime=${encodeURIComponent(new Date(end - 3600000).toISOString())}&endTime=${encodeURIComponent(new Date(end + 1000).toISOString())}`;
  const metrics = await jsonRequest(
    `${baseUrl}/api/metrics/performance?${query}`,
  );
  assert.equal(metrics.body.totalRequests, 3);
  assert.equal(metrics.body.successRequests, 3);
  assert.equal(metrics.body.failedRequests, 0);
  assert.ok(metrics.body.totalCostUsd > 0);
  const series = await jsonRequest(
    `${baseUrl}/api/metrics/performance/timeseries?${query}`,
  );
  assert.equal(
    series.body.timeseries.reduce(
      (sum: number, point: any) => sum + point.totalRequests,
      0,
    ),
    3,
  );
  const schema = await jsonRequest(`${baseUrl}/api/usage/schema`);
  assert.ok(schema.body.measures.some((measure: any) => measure.id === "cost"));
  assert.ok(schema.body.fields.some((field: any) => field.name === "model" && field.dimension));
  const byModel = await jsonRequest(
    `${baseUrl}/api/usage/series?${query}&measures=requests,cost&groupBy=model`,
  );
  assert.deepEqual(
    byModel.body.series.map((entry: any) => entry.key).sort(),
    ["claude-*", "claude-sonnet-4.5"],
  );
  assert.equal(byModel.body.totals.requests, 3);
  assert.ok(byModel.body.totals.cost > 0);
  const filtered = await jsonRequest(
    `${baseUrl}/api/usage/series?${query}&measures=requests&f=${encodeURIComponent("model:is:claude-sonnet-4.5")}`,
  );
  assert.equal(filtered.body.totals.requests, 2);
  const filteredMetrics = await jsonRequest(
    `${baseUrl}/api/metrics/performance?${query}&f=${encodeURIComponent("model:not:claude-sonnet-4.5")}`,
  );
  assert.equal(filteredMetrics.body.totalRequests, 1);
  const modelValues = await jsonRequest(
    `${baseUrl}/api/usage/values?${query}&field=model`,
  );
  assert.deepEqual(modelValues.body.values[0], { value: "claude-sonnet-4.5", count: 2 });
  for (const bad of [
    `series?${query}&measures=nope`,
    `series?${query}`,
    `series?${query}&measures=cost&groupBy=cost`,
    `series?${query}&measures=cost&f=nope:is:1`,
    `values?${query}&field=cost`,
  ]) {
    const refused = await jsonRequest(`${baseUrl}/api/usage/${bad}`);
    assert.equal(refused.response.status, 400, bad);
    assert.ok(refused.body.error, bad);
  }
  const filteredHistory = await jsonRequest(
    `${baseUrl}/api/history?${query}&f=${encodeURIComponent("model:is:claude-*")}`,
  );
  assert.equal(filteredHistory.body.total, 1);

  const history = await jsonRequest(
    `${baseUrl}/api/history?${query}&limit=2&offset=0`,
  );
  assert.equal(history.body.total, 3);
  assert.equal(history.body.totalPages, 2);
  assert.equal(history.body.currentPage, 1);
  assert.equal(history.body.entries.length, 2);
  const latest = history.body.entries[0];
  assert.equal(latest.model, "claude-sonnet-4.5");
  assert.equal(latest.accountId, accountId);
  assert.ok(Number.isInteger(latest.id));
  assert.ok(latest.costUsd > 0);
  assert.ok(latest.cumulativeCostUsd > 0);
  assert.ok(latest.usage.output_tokens > 0);
  assert.ok(latest.cost.total_cost_usd > 0);
  assert.ok(latest.timing.total_time_ms >= 0);
  assert.equal(latest.kiroCredits, 0.25);
  const secondPage = await jsonRequest(
    `${baseUrl}/api/history?${query}&limit=2&offset=2`,
  );
  assert.equal(secondPage.body.entries.length, 1);
  assert.equal(secondPage.body.currentPage, 2);
  // What the History chart reads: cost over time among successful requests.
  const spend = await jsonRequest(
    `${baseUrl}/api/usage/series?${query}&measures=cost&groupBy=model&f=${encodeURIComponent("outcome:is:success")}`,
  );
  assert.ok(spend.body.totals.cost > 0);
  assert.equal(spend.body.intervalMs, 600000);
  assert.ok(spend.body.timestamps.length > 0);

  const admin = await fetch(`${baseUrl}/`);
  assert.equal(admin.status, 200);
  assert.match(await admin.text(), /Kiro account pool/);
  assert.equal(inferenceBodies.length, 3);
});

test("requested models reach Kiro unchanged, including Opus and Fable", async (t) => {
  const { baseUrl, inferenceBodies } = await createHarness(t);
  await importAccount(baseUrl, "good-key");
  for (const model of ["claude-opus-4-6", "claude-opus-5-5", "claude-fable-5-1", "claude-sonnet-5-5"]) {
    const result = await sendMessage(baseUrl, model);
    assert.equal(result.response.status, 200, model);
    assert.equal(result.body.model, model, "the response reports the model that was requested and served");
  }
  const sent = inferenceBodies.map((b) => b.conversationState.currentMessage.userInputMessage.modelId);
  assert.deepEqual(sent, ["claude-opus-4.6", "claude-opus-5.5", "claude-fable-5.1", "claude-sonnet-5.5"]);
});

test("Claude Code progress labels go to Haiku 5.5 with notes; other turns keep their model", async (t) => {
  const { baseUrl, inferenceBodies } = await createHarness(t);
  await importAccount(baseUrl, "good-key");
  const conversation = [
    { role: "user", content: "Fix the null check in validate.ts" },
    { role: "assistant", content: [{ type: "tool_use", id: "toolu_1", name: "Read", input: { file_path: "src/validate.ts" } }] },
    { role: "user", content: [{ type: "tool_result", tool_use_id: "toolu_1", content: "export function validate() {}" }] },
  ];
  const send = (lastText: string, userAgent: string) =>
    jsonRequest(`${baseUrl}/v1/messages`, {
      method: "POST",
      headers: { "user-agent": userAgent },
      body: JSON.stringify({
        model: "claude-opus-5-5",
        max_tokens: 32000,
        system: "You are Claude Code.",
        tools: [{ name: "Read", input_schema: { type: "object" } }],
        thinking: { type: "adaptive" },
        messages: [...conversation, { role: "user", content: [{ type: "text", text: lastText }] }],
      }),
    });
  const sentModel = (index: number) => inferenceBodies[index].conversationState.currentMessage.userInputMessage.modelId;

  const label = await send(claudeCodeLabelPrompt(), "claude-cli/2.1.287 (external, cli)");
  assert.equal(label.response.status, 200);
  assert.equal(label.body.model, "claude-haiku-5-5", "the response names the model that served it");
  assert.equal(sentModel(0), "claude-haiku-5.5");
  const state = inferenceBodies[0].conversationState;
  assert.equal(state.history, undefined, "one message, not the subagent's conversation");
  assert.equal(state.currentMessage.userInputMessage.userInputMessageContext?.tools, undefined);
  const content = state.currentMessage.userInputMessage.content;
  assert.match(content, /^You write a 3-5 word progress label/);
  assert.match(content, /<notes>\nuser: Fix the null check in validate.ts\ncall Read\(\{"file_path":"src\/validate.ts"\}\)\nresult: export function validate\(\) \{\}\n<\/notes>/);
  assert.doesNotMatch(content, /You are Claude Code\./);

  const turn = await send("Now run the tests.", "claude-cli/2.1.287 (external, cli)");
  assert.equal(turn.body.model, "claude-opus-5-5");
  assert.equal(sentModel(1), "claude-opus-5.5");
  const otherClient = await send(claudeCodeLabelPrompt(), "curl/8.5.0");
  assert.equal(otherClient.body.model, "claude-opus-5-5");
  assert.equal(sentModel(2), "claude-opus-5.5");

  // The request Claude Code 2.1.287 really sends: prompt merged after the tool
  // result, system messages after it.
  const captured = JSON.parse(fs.readFileSync(path.resolve(process.cwd(), "test/fixtures/claude-code-2.1.287-agent-label.json"), "utf8"));
  const real = await jsonRequest(`${baseUrl}/v1/messages`, {
    method: "POST",
    headers: { "user-agent": "claude-cli/2.1.287 (external, cli)" },
    body: JSON.stringify({ ...captured, stream: false }),
  });
  assert.equal(real.response.status, 200);
  assert.equal(real.body.model, "claude-haiku-5-5");
  assert.equal(sentModel(3), "claude-haiku-5.5");
  assert.equal(inferenceBodies[3].conversationState.history, undefined);

  const history = await jsonRequest(`${baseUrl}/api/history`);
  assert.deepEqual(
    history.body.entries.map((entry: any) => entry.model).reverse(),
    ["claude-haiku-5-5", "claude-opus-5-5", "claude-opus-5-5", "claude-haiku-5-5"],
    "the request log records the model actually used",
  );
});

test("Kiro errors preserve their original message and upstream HTTP status", async (t) => {
  const { baseUrl } = await createHarness(t);
  await importAccount(baseUrl, "kiro-error");
  const result = await sendMessage(baseUrl, "claude-sonnet-4-5");
  assert.equal(result.response.status, 403);
  assert.match(JSON.stringify(result.body), /Due to suspicious activity, Kiro has paused this account/);
  assert.equal(result.body.error.upstream.upstream_status, 403);
  assert.equal(result.body.error.upstream.source, "http");
  assert.doesNotMatch(JSON.stringify(result.body), /temporary issues/);
});

test("a session sticks to one account across models; failures fail over", async (t) => {
  const { baseUrl, inferenceHeaders } = await createHarness(t);
  await importAccount(baseUrl, "good-key");
  await importAccount(baseUrl, "good-key-2");
  const send = (model: string, user: string) =>
    jsonRequest(`${baseUrl}/v1/messages`, {
      method: "POST",
      body: JSON.stringify({ model, metadata: { user_id: user }, messages: [{ role: "user", content: "hi" }] }),
    });
  for (const model of ["claude-opus-4-6", "claude-haiku-4-5", "claude-sonnet-4-5", "claude-opus-4-6"])
    assert.equal((await send(model, "user_x_account__session_11111111-1111-4111-8111-111111111111")).response.status, 200);
  const used = new Set(inferenceHeaders.map((h) => h.authorization));
  assert.equal(used.size, 1, "one session, one account, regardless of model");
});

test("a rate-limited account hands the request to the next one", async (t) => {
  const { baseUrl, inferenceHeaders } = await createHarness(t);
  const limited = await importAccount(baseUrl, "rate-limited");
  const good = await importAccount(baseUrl, "good-key");
  await jsonRequest(`${baseUrl}/api/accounts/${good}`, { method: "PATCH", body: JSON.stringify({ priority: 2 }) });
  const result = await sendMessage(baseUrl, "claude-sonnet-4-5");
  assert.equal(result.response.status, 200);
  assert.deepEqual(inferenceHeaders.map((h) => h.authorization), ["Bearer rate-limited", "Bearer good-key"]);
  // A rate limit is temporary: the account stays in the pool.
  const listed = (await jsonRequest(`${baseUrl}/api/accounts`)).body.accounts;
  assert.equal(listed.find((a: { id: number }) => a.id === limited).autoDisabled, false);
});

test("when every account fails, a rate limit is reported over the last error", async (t) => {
  const { baseUrl, inferenceHeaders } = await createHarness(t);
  await importAccount(baseUrl, "rate-limited");
  const spent = await importAccount(baseUrl, "bad-key");
  // The spent account is tried last, so its 402 is the last answer.
  await jsonRequest(`${baseUrl}/api/accounts/${spent}`, { method: "PATCH", body: JSON.stringify({ priority: 2 }) });
  const result = await sendMessage(baseUrl, "claude-sonnet-4-5");
  assert.deepEqual(inferenceHeaders.map((h) => h.authorization), ["Bearer rate-limited", "Bearer bad-key"]);
  assert.equal(result.response.status, 429);
  assert.match(JSON.stringify(result.body), /USER_REQUEST_RATE_EXCEEDED|Too many requests/);
});

test("when every account fails, the client gets the last real Kiro error", async (t) => {
  const { baseUrl } = await createHarness(t);
  await importAccount(baseUrl, "kiro-error");
  await importAccount(baseUrl, "bad-key");
  const result = await sendMessage(baseUrl, "claude-sonnet-4-5");
  assert.ok([402, 403].includes(result.response.status), String(result.response.status));
  assert.match(JSON.stringify(result.body), /Quota exhausted|suspicious activity/);
});

test("Kiro metadata refusals preserve their reason without disabling the credential", async (t) => {
  const { baseUrl, inferenceHeaders } = await createHarness(t);
  const accountId = await importAccount(baseUrl, "kiro-refusal");
  const expected = {
    type: "error",
    error: {
      type: "permission_error",
      code: "CONTENT_FILTERED",
      message: "Your access to this model has been temporarily restricted due to excessive content refusals.",
    },
  };

  const json = await sendMessage(baseUrl, "claude-opus-5-5");
  assert.equal(json.response.status, 403);
  assert.equal(json.body.type, expected.type);
  assert.equal(json.body.error.type, expected.error.type);
  assert.equal(json.body.error.code, expected.error.code);
  assert.ok(json.body.error.message.startsWith(expected.error.message));
  assert.equal(json.body.error.upstream.upstream_status, 200);
  assert.equal(json.body.error.upstream.event_type, "metadataEvent");

  const account = await jsonRequest(`${baseUrl}/api/accounts/${accountId}`);
  assert.equal(account.body.autoDisabled, false);

  const response = await fetch(`${baseUrl}/v1/messages`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ model: "claude-opus-5-5", stream: true, messages: [{ role: "user", content: "hello" }] }),
  });
  assert.equal(response.status, 200);
  const sse = await response.text();
  const errorEvent = sse.split("\n")
    .filter((line) => line.startsWith("data: "))
    .map((line) => JSON.parse(line.slice(6)))
    .find((event) => event.type === "error");
  assert.equal(errorEvent.type, expected.type);
  assert.equal(errorEvent.error.type, expected.error.type);
  assert.equal(errorEvent.error.code, expected.error.code);
  assert.ok(errorEvent.error.message.startsWith(expected.error.message));
  assert.deepEqual(errorEvent.error.upstream.payload, json.body.error.upstream.payload);
  assert.doesNotMatch(sse, /closed the stream|message_stop/);
  assert.equal(inferenceHeaders.filter((headers) => headers.authorization === "Bearer kiro-refusal").length, 2);
});

test("a reply Kiro cuts off (no metering event) is reported as an error, not end_turn", async (t) => {
  const { baseUrl } = await createHarness(t);
  await importAccount(baseUrl, "kiro-truncates");
  const json = await sendMessage(baseUrl, "claude-sonnet-4-6");
  assert.equal(json.response.status, 502);
  assert.equal(json.body.type, "error");
  assert.match(json.body.error.message, /closed the stream before finishing/);

  const response = await fetch(`${baseUrl}/v1/messages`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ model: "claude-sonnet-4-6", stream: true, messages: [{ role: "user", content: "hello" }] }),
  });
  const sse = await response.text();
  assert.match(sse, /Half a repl/);
  assert.doesNotMatch(sse, /end_turn|message_stop/);
  assert.match(sse, /event: error\ndata: \{"type":"error","error":\{"type":"overloaded_error","message":"Kiro closed the stream before finishing/);
});
