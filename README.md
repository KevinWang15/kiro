# Local Kiro Adapter

Run a local Anthropic-compatible API backed by your Kiro accounts. Manage credentials, proxies, credits, and usage through a small admin UI. Data stays in one SQLite file.

## Quick start

Requires **Node.js 24+**.

```bash
npm install
npm run build
PORT=48763 npm start
```

Open **http://127.0.0.1:48763/** and import your Kiro credential JSON. You can paste one account, a nested multi-account export, or a raw Kiro API key. OAuth credentials are automatically exchanged for fresh access tokens.

## Connect Claude Code

Use the admin page's **Copy setup script** button, or run:

```bash
export ANTHROPIC_BASE_URL=http://127.0.0.1:48763
export ANTHROPIC_API_KEY=sk-ant-api03-dummykey123123123123

# programmatically approve this API Key
(cat ~/.claude.json 2>/dev/null || echo 'null') | jq --arg key "${ANTHROPIC_API_KEY: -20}" '(. // {}) | .customApiKeyResponses.approved |= ([.[]?, $key] | unique)' > ~/.claude.json.tmp && mv ~/.claude.json.tmp ~/.claude.json
```

Any non-empty API key is accepted. The approval snippet requires `jq`.

Available endpoints:

- `POST /v1/messages` — Anthropic JSON and streaming SSE
- `POST /v1/messages/count_tokens` — local token estimation

Kiro assigns accounts to one of two chat APIs through its `create_response_api`
experiment, and may answer an account in the CreateResponse group with 429
`USER_REQUEST_RATE_EXCEEDED` on the older `generateAssistantResponse`. Like the
Kiro IDE, the adapter reads each account's feature configuration (cached for 15
minutes) and sends that account's requests to `POST /v1/responses` on
`runtime.<region>.kiro.dev`. Other accounts, and accounts whose configuration
can't be read, use `generateAssistantResponse`. The API used appears as `api` in
`[route]` logs and as `api=` in error messages.

A request's adaptive thinking and reasoning effort (`output_config.effort`) go
to Kiro as request fields: `additionalModelRequestFields` on
`generateAssistantResponse`, `reasoning` on `/v1/responses`. Kiro's
`ListAvailableModels` says which thinking types and effort levels each model
takes, and Kiro answers anything else with 400, so the adapter reads each
account's model list (cached for 15 minutes) and sends only what it lists.
Adaptive thinking that names no effort is sent as `high`, the Messages API's
default. What can't go as a field is written as a `<thinking_mode>` tag at the
top of the prompt, as before: a level Kiro doesn't list for the model, a
thinking budget (`thinking.type: "enabled"`), and any request made while the
model list can't be read. The effort sent as a field appears as `effort` in
`[route]` result logs.

Signed thinking and redacted reasoning are replayed through Kiro's native
`reasoningContent` field. When thinking display is `omitted`, the adapter saves
the original text locally in SQLite and restores it by signature on later
requests, including after restarts. Keep the database when resuming or moving
conversations. Text already discarded by older adapter versions cannot be
reconstructed from an empty thinking block alone.

Trailing assistant prefills are preserved as history, followed by an empty user
turn for continuation. This retains their context; Kiro's user-turn request
format does not guarantee exact prefix completion.

API failures include Kiro's original error code, event metadata, upstream HTTP
status, request ID, and a local diagnostic ID in `error.message` and
`error.upstream`, for both JSON and SSE responses. Matching `[kiro-error]` server
log entries include replay/cache counts and the requested and upstream model IDs.
Replay diagnostics contain counts without dumping request bodies or
authorization headers.
An error with client status 403 and `upstream_http=200` is an adapter-reported
refusal in Kiro's response stream; it is distinct from an upstream HTTP 403.

## Accounts and proxies

The admin page supports bulk imports, token refresh, credit balances, account tests, editing, and pooling with failover. OAuth tokens refresh automatically in the background, and usage is checked periodically.

Inference and MCP requests preserve a non-empty configured `profileArn` (or
`profile_arn`). Otherwise, Builder ID and legacy OAuth accounts use the Builder
ID profile default, and GitHub, Google, or `social` accounts use the social
profile default. API-key accounts receive no default ARN. These defaults apply
to outgoing requests without changing stored credentials. Usage lookups omit
the Builder ID placeholder and preserve real configured profiles.

Assign an HTTP, HTTPS, or SOCKS5 proxy to route inference, token exchange, credit lookup, and MCP traffic:

```text
127.0.0.1:6152          HTTP proxy (scheme defaults to http)
http://127.0.0.1:6152   HTTP proxy
https://proxy.example   HTTPS proxy
socks5://127.0.0.1:6153 SOCKS5 proxy
```

Explicit schemes are honored; there is no protocol auto-detection. Proxy tests time out after two seconds.

## Metrics and history

Open **http://127.0.0.1:48763/metrics** for request, cost, latency and token charts. Choose a quick or custom time range, or drag across the overview chart to select one.

**GET `/metrics/prometheus`** exports Prometheus text metrics for the total remaining credit pool, per-account remaining credits and limits, and the number of accounts with reporting or pending balance data. The pool total is omitted until at least one account has a valid balance reading; pending accounts are never counted as zero.

The **Usage** section draws one chart per measure, all split by the same field:

- **Measures**: cost (total, per token kind, per request), Kiro credits, requests (all, successful, failed, success rate), tokens (total, per kind, cache hit rate), and speed (average latency, time to first token, output tokens per second). Measures that add up are stacked bars; rates and averages are one line per group, computed as summed numerator over summed denominator.
- **Split by** model, account, outcome or status code. The eight largest groups each get a color and the rest are folded into "Other". Click a legend entry to hide it from the charts.
- A model has the same color wherever it appears: its family's badge color (violet for Opus, amber for Sonnet, red for Fable, green for Haiku, neutral for other models), with a shade per version. The browser remembers which shade a version took.
- Each chart shows its total and the change against the period of the same length just before.
- The table under the charts lists every group with each chosen measure. Click a column to sort, or a row to filter by it.

Open **http://127.0.0.1:48763/history** for estimated cost over time, which "Split by" can stack by model or account, and expandable request details, including tokens, cost breakdown, timing, Kiro credits, and cumulative consumption.

Both pages have a filter bar. Type or pick a field, then a condition, then its values:

- Model, account, outcome and status code match by value: `=`, `≠`, `is one of`, `is none of`, and for accounts and status codes `exists` / `does not exist`. Values are listed with their request counts in the selected time range, narrowed by the other filters.
- Cost, token counts, latency, time to first token and Kiro credits compare with a number: `=`, `≠`, `>`, `≥`, `<`, `≤`.
- Click a filter to edit it, `×` to remove it. Backspace in the empty field steps back into the last one.
- History lists successful requests only, so it offers no outcome or status code filter.

The time range, filters, measures and split are kept in the page address, so a view can be reloaded, bookmarked, and stepped through with Back.

## Local data and development

- Default database: `data/kiro.db`
- Configuration: `HOST`, `PORT`, `KIRO_DB_PATH`
- Development server: `npm run dev`
- Tests: `npm test`

Keep the service bound to localhost; it has no authentication. USD values are token-based estimates, not invoices.
