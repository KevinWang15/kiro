// A request's thinking mode and reasoning effort, sent to Kiro as request
// fields.
//
// Kiro takes them in additionalModelRequestFields on
// generateAssistantResponse and as `reasoning` on CreateResponse, and
// ListAvailableModels says what each model accepts
// (additionalModelRequestFieldsSchema). Kiro checks a request against that
// schema and answers 400 for a value outside it (xhigh on Opus 4.6, any field
// on Sonnet 4.5), so the account's model list takes precedence whenever available.
// A failed first read is distinct from a list that omits the model.
// Seen on 2026-11-28: Fable 5.2 lists thinking type "adaptive" and
// output_config.effort low, medium, high, xhigh and max; with effort sent as
// a field Kiro echoed it back, reasoned longer and metered more at max than
// at low.
//
// What Kiro has no field value for stays in the thinking tag the converter
// writes at the top of the prompt, as before.

import { DEFAULT_EFFORT, type MessagesRequest, type ModelRequestFields } from "./types.ts";
import { mapModel } from "./utils.ts";

// Opus 5.5 lowered its Messages API default. Kiro's own default can differ.
// Only supply a level when the client actually requests adaptive thinking.
// https://platform.claude.com/docs/en/build-with-claude/effort
export function adaptiveEffort(req: MessagesRequest): string {
  return req.output_config?.effort ||
    (mapModel(req.model) === "claude-opus-5.5" ? "medium" : DEFAULT_EFFORT);
}

const PER_MESSAGE_BETA = "mid-conversation-output-config-2026-07-01";
const OPUS_LEVELS = new Set(["low", "medium", "high", "xhigh", "max"]);

// Kiro has one reasoning field for this generation. Resolve the active level
// before folding system entries, which discards empty effort-only messages.
// https://platform.claude.com/docs/en/build-with-claude/effort-per-message
export function applyTurnEffort(req: MessagesRequest, beta?: string): MessagesRequest {
  if (!beta?.split(",").some((name) => name.trim() === PER_MESSAGE_BETA) ||
      mapModel(req.model) !== "claude-opus-5.5" ||
      (req.thinking && req.thinking.type !== "adaptive")) return req;

  // Only a user turn with fresh input starts a new level. An effort message
  // immediately after that user input also applies to the current turn.
  const lastInput = req.messages.findLastIndex((message) =>
    message?.role === "user" && (typeof message.content === "string"
      ? message.content.length > 0
      : Array.isArray(message.content) && message.content.some((b) => b?.type !== "tool_result")));
  if (lastInput < 0) return req;
  for (let i = Math.min(lastInput + 1, req.messages.length - 1); i >= 0; i--) {
    const message = req.messages[i];
    if (message?.role !== "system") continue;
    const level = message.output_config?.effort;
    if (!level) continue;
    if (!OPUS_LEVELS.has(level)) return req;
    return { ...req, output_config: { ...req.output_config, effort: level } };
  }
  return req;
}

export const MODEL_LIST_TTL_MS = 15 * 60_000;
export const MODEL_LIST_RETRY_MS = 60_000;
export const MODEL_LIST_TIMEOUT_MS = 5_000;
// The list came in one page of 25 models; a longer one is followed this far.
export const MODEL_LIST_MAX_PAGES = 10;

const EFFORT_FIELDS = ["output_config", "reasoning"] as const;

/** What Kiro's schema lets a request say for one model. */
export interface ModelControls {
  thinkingTypes: string[];
  // Claude models take the effort under output_config, as the Messages API
  // does; the other models that have one take it under reasoning.
  effortField?: (typeof EFFORT_FIELDS)[number];
  effortLevels: string[];
}

/** Models by Kiro's id; one Kiro lists no fields for is absent. */
export type ModelCatalog = Map<string, ModelControls>;

/**
 * A failed first lookup must not silently turn a supported effort into
 * prompt text. Use the observed Opus 5.5 schema only while the catalog is
 * unavailable. A successful list (even one omitting a model or level) and
 * the last good list for this sign-in always win. Never reuse another
 * account's catalog or infer support from a model family name.
 */
export function controlsForModel(
  catalog: ModelCatalog | undefined,
  modelId: string,
): ModelControls | undefined {
  if (catalog) return catalog.get(modelId);
  if (modelId !== "claude-opus-5.5") return undefined;
  return {
    thinkingTypes: ["adaptive"],
    effortField: "output_config",
    effortLevels: [...OPUS_LEVELS],
  };
}

const record = (value: unknown): Record<string, unknown> | undefined =>
  typeof value === "object" && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined;

const strings = (value: unknown): string[] =>
  Array.isArray(value) ? value.filter((item): item is string => typeof item === "string") : [];

// The enum of a property reached through nested `properties`.
function enumAt(schema: unknown, ...path: string[]): string[] {
  let node = record(schema);
  for (const name of path) node = record(record(node?.properties)?.[name]);
  return strings(node?.enum);
}

function modelControls(schema: unknown): ModelControls | undefined {
  const effortField = EFFORT_FIELDS.find((field) => enumAt(schema, field, "effort").length > 0);
  const controls: ModelControls = {
    thinkingTypes: enumAt(schema, "thinking", "type"),
    effortField,
    effortLevels: effortField ? enumAt(schema, effortField, "effort") : [],
  };
  return controls.thinkingTypes.length > 0 || effortField ? controls : undefined;
}

/** Adds one page of ListAvailableModels' `models` to the catalog. */
export function addModels(catalog: ModelCatalog, models: unknown): void {
  if (!Array.isArray(models)) return;
  for (const model of models) {
    const id = record(model)?.modelId;
    const controls = modelControls(record(model)?.additionalModelRequestFieldsSchema);
    if (typeof id === "string" && controls) catalog.set(id, controls);
  }
}

/**
 * The fields that say what the request asked for, as far as Kiro lists them
 * for the model. Undefined when it lists none of it.
 */
export function modelRequestFields(
  req: MessagesRequest,
  controls: ModelControls | undefined,
): ModelRequestFields | undefined {
  if (!controls) return undefined;
  const fields: ModelRequestFields = {};
  const adaptive = req.thinking?.type === "adaptive";
  if (adaptive && controls.thinkingTypes.includes("adaptive"))
    fields.thinking = { type: "adaptive" };
  // Adaptive thinking that names no effort runs at the Messages API's default.
  const effort = adaptive ? adaptiveEffort(req) : req.output_config?.effort;
  if (effort && controls.effortField && controls.effortLevels.includes(effort))
    fields[controls.effortField] = { effort };
  return Object.keys(fields).length > 0 ? fields : undefined;
}

/** The effort level a request carries as a field. */
export const fieldEffort = (fields: ModelRequestFields | undefined): string | undefined =>
  fields?.output_config?.effort ?? fields?.reasoning?.effort;
