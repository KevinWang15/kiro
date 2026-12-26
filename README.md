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
account's model list and caches it for 15 minutes. A successful list always
wins, even when it omits a model or level. A failed refresh retains the last
complete list for that sign-in. After a failed first read, the adapter retries
the lookup after one minute. In the meantime, for `claude-opus-5.5` only,
it uses the known adaptive thinking type and the five supported effort levels
(`low`, `medium`, `high`, `xhigh`, `max`). The `model-controls-fallback` route
event identifies requests that used these fields without a readable list.

When adaptive thinking is enabled and the client omits the effort level,
Opus 5.5 uses the [Messages API default](https://platform.claude.com/docs/en/build-with-claude/effort)
of `medium`. Other models keep the adapter's `high` fallback. Explicit levels
take precedence.

On Opus 5.5, clients can opt into
[per-message effort changes](https://platform.claude.com/docs/en/build-with-claude/effort-per-message)
by adding `mid-conversation-output-config-2026-07-01` to `anthropic-beta`.
The adapter reads `output_config.effort` from system messages and sends one
level to Kiro for the current generation. Changes take effect with fresh
user input and persist until changed again. Tool results alone do not
activate a pending change. Kiro may cache the prompt differently.

The converter uses a thinking tag for unsupported adaptive effort levels,
explicit thinking budgets, or an unreadable list on other models. The effort sent as a
field appears as `effort` in `[route]` result logs.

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

In **Bulk import**, choose a saved proxy under **Proxy assignment** to use it for token exchange and every new account in the batch. **No proxy** and **Random working proxy** remain available. The import API accepts `"proxyMode": "fixed"` with a numeric `proxyId`.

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

## Token accounting

Expand a request in History to see how its usage was measured. The same label
appears as `tokenSource` in `/api/history` and as `x-kiro-token-source` on
completed JSON responses. Streaming clients get final counters in the last
`message_delta`. HTTP response headers have already been sent at that point.

| Source | Meaning |
|---|---|
| `provider` | Last valid upstream snapshot. The legacy API can return disjoint counters in `metadataEvent.tokenUsage`. For standard Responses usage, cached input is already part of the total input count. |
| `context` | The reported context percentage gives a combined total. Local estimates split that total among input, output and simulated cache categories. |
| `local` | Only local message and output estimates are available. |

The first start adds a nullable `tokenSource` column to existing databases.
Old entries remain unclassified. The adapter never retroactively changes past
costs. Claude list-price estimates and Kiro credits are recorded independently.
A context percentage alone cannot identify the true split or billing details.

The cache simulator looks for a matching prefix just before dispatch.
A slow answer cannot retroactively expire a hit. Each attempt keeps its
own snapshot. After a successful reply the simulator saves the measured
or inferred context for up to five minutes. When the context shrinks,
the previous total can no longer be used to estimate new output.

For Opus 5.5 requests with a five-minute cache marker on the final content
block or on the request, the simulator also keeps the cacheable input size.
It matches the conversation, system prompt, model, tools and message prefix.
The previous output is excluded from the simulated read, even when the next
context is smaller. The estimate counts the remaining prompt as a write
and treats prompts under [512 tokens](https://platform.claude.com/docs/en/build-with-claude/prompt-caching)
as uncached. These estimates describe Claude list pricing. Actual Kiro cache
hits are unknown unless the provider supplies the breakdown, which always
takes precedence.

### Checking whether the upstream sent counts

Set `KIRO_LOG_TOKEN_USAGE=1` to emit one line beginning with `[kiro-usage]`
for each successfully analyzed JSON or streaming response. The rest of
the line is JSON. This log is disabled by default. It includes the API,
a restricted model label, stream flag, context estimate, credits, final
counters and estimated USD. It never includes prompt text, reply text,
reasoning, account or request identifiers, or raw provider payloads.

| `provider` | Interpretation |
|---|---|
| `accepted` | At least one valid provider token snapshot. The last valid one supplies the final counts. |
| `rejected` | A counter field was present but no complete valid snapshot was available. |
| `absent` | Metadata or a completion event arrived without recognized counter fields. Context percentage or credits alone are insufficient. |
| `no-event` | No decoded usage-bearing metadata or completion event was observed. |

Check `accepted` and `rejected` for mixed snapshots. The `source` field
explains which numbers the adapter returned. An `accepted` record reflects
a recognized provider format, without independent billing verification.
A non-completing request can have no line at all. Do not infer missing
provider counters just from the absence of a log entry.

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
