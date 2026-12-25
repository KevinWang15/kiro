import type { KiroModelApi } from "./create-response.ts";
import type { TokenSource } from "./provider-usage.ts";
import type { UsageTokens } from "../usage/pricing.ts";

// One accumulator per response. Nothing is taken from the raw payload except
// the presence and validity of recognized counter fields.
export class UsageLog {
  private events = 0;
  private accepted = 0;
  private rejected = 0;

  private constructor(
    private readonly api: KiroModelApi,
    private readonly stream: boolean,
  ) {}

  static start(api: KiroModelApi, stream: boolean): UsageLog | undefined {
    if (process.env.KIRO_LOG_TOKEN_USAGE === "1")
      return new UsageLog(api, stream);
  }

  observe(present: boolean, valid: boolean) {
    this.events++;
    if (valid) this.accepted++;
    else if (present) this.rejected++;
  }

  finish(
    model: string,
    source: TokenSource,
    contextTokens: number | null,
    credits: number | null,
    tokens: UsageTokens,
    estimatedUsd: number,
  ) {
    const provider = this.accepted
      ? "accepted"
      : this.rejected
        ? "rejected"
        : this.events
          ? "absent"
          : "no-event";
    // Do not log arbitrary model labels, payloads, IDs, keys or error text.
    const modelLabel =
      /^claude-(?:opus|sonnet|haiku|fable)-\d{1,2}(?:[.-]\d{1,2})?$/.test(model)
        ? model
        : "other";
    console.info(
      "[kiro-usage]",
      JSON.stringify({
        api: this.api,
        stream: this.stream,
        model: modelLabel,
        provider,
        usage_events: this.events,
        accepted: this.accepted,
        rejected: this.rejected,
        source,
        context_tokens: contextTokens,
        credits: Number.isFinite(credits) ? credits : null,
        input_tokens: tokens.input_tokens,
        output_tokens: tokens.output_tokens,
        cache_read_input_tokens: tokens.cache_read_input_tokens,
        cache_creation_input_tokens: tokens.cache_creation_input_tokens,
        estimated_usd: estimatedUsd,
      }),
    );
  }
}
