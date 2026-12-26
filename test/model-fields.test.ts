import test from "node:test";
import assert from "node:assert/strict";
import { convertRequest } from "../src/kiro/converter.ts";
import { toCreateResponseRequest } from "../src/kiro/create-response.ts";
import {
  addModels,
  controlsForModel,
  applyTurnEffort,
  fieldEffort,
  modelRequestFields,
  type ModelCatalog,
} from "../src/kiro/model-fields.ts";
import type { MessagesRequest } from "../src/kiro/types.ts";
import { kiroModelList } from "./helpers.ts";

const catalog: ModelCatalog = new Map();
addModels(catalog, kiroModelList.models);
const controls = (modelId: string) => catalog.get(modelId);

const request = (model: string, extra: Partial<MessagesRequest> = {}): MessagesRequest => ({
  model,
  system: "Be brief.",
  messages: [{ role: "user", content: "Hi" }],
  ...extra,
});
const adaptive = { type: "adaptive", budget_tokens: 0 };
const firstTurn = (req: MessagesRequest, withCatalog = true) => {
  const converted = convertRequest(req, withCatalog ? { modelControls: controls } : undefined);
  return {
    fields: converted.additionalModelRequestFields,
    text: converted.conversationState.currentMessage.userInputMessage.content,
  };
};

test("Kiro's model list says which fields each model takes", () => {
  assert.deepEqual(catalog.get("claude-fable-5.2"), {
    thinkingTypes: ["adaptive"],
    effortField: "output_config",
    effortLevels: ["low", "medium", "high", "xhigh", "max"],
  });
  assert.deepEqual(catalog.get("claude-opus-4.6")?.effortLevels, ["low", "medium", "high", "max"]);
  assert.deepEqual(catalog.get("gpt-5.6-sol"), {
    thinkingTypes: [],
    effortField: "reasoning",
    effortLevels: ["none", "low", "medium", "high", "xhigh", "max"],
  });
  // Models Kiro lists no fields for are absent.
  assert.equal(catalog.has("claude-sonnet-4.5"), false);
  assert.equal(catalog.has("auto"), false);

  const odd: ModelCatalog = new Map();
  for (const models of [undefined, "x", [null, 5, {}, { modelId: 7 }, { modelId: "m", additionalModelRequestFieldsSchema: [] }]])
    addModels(odd, models);
  assert.equal(odd.size, 0);
});

test("a request's thinking mode and effort become the fields Kiro lists", () => {
  const fields = (model: string, extra: Partial<MessagesRequest>) =>
    modelRequestFields(request(model, extra), catalog.get(model));

  assert.deepEqual(fields("claude-fable-5.2", { thinking: adaptive, output_config: { effort: "max" } }), {
    thinking: { type: "adaptive" },
    output_config: { effort: "max" },
  });
  // Adaptive thinking that names no effort runs at the Messages API's default.
  assert.deepEqual(fields("claude-fable-5.2", { thinking: adaptive }), {
    thinking: { type: "adaptive" },
    output_config: { effort: "high" },
  });
  // An effort without thinking is still what the client asked for.
  assert.deepEqual(fields("claude-fable-5.2", { output_config: { effort: "low" } }), {
    output_config: { effort: "low" },
  });
  // A level Kiro doesn't list for the model isn't sent: Kiro answers it 400.
  assert.deepEqual(fields("claude-opus-4.6", { thinking: adaptive, output_config: { effort: "xhigh" } }), {
    thinking: { type: "adaptive" },
  });
  // Kiro has no field for a thinking budget.
  assert.equal(fields("claude-fable-5.2", { thinking: { type: "enabled", budget_tokens: 8000 } }), undefined);
  assert.deepEqual(
    fields("claude-fable-5.2", { thinking: { type: "enabled", budget_tokens: 8000 }, output_config: { effort: "medium" } }),
    { output_config: { effort: "medium" } },
  );
  assert.deepEqual(fields("gpt-5.6-sol", { output_config: { effort: "xhigh" } }), { reasoning: { effort: "xhigh" } });
  assert.equal(fields("claude-fable-5.2", {}), undefined);
  assert.equal(fields("claude-sonnet-4.5", { thinking: adaptive, output_config: { effort: "high" } }), undefined);

  assert.equal(fieldEffort({ output_config: { effort: "max" } }), "max");
  assert.equal(fieldEffort({ reasoning: { effort: "low" } }), "low");
  assert.equal(fieldEffort({ thinking: { type: "adaptive" } }), undefined);
  assert.equal(fieldEffort(undefined), undefined);
});

test("what goes as fields is not also written into the prompt", () => {
  const max = { thinking: adaptive, output_config: { effort: "max" } };
  // Claude Code's names are dashed; the list is looked up by Kiro's id.
  const sent = firstTurn(request("claude-fable-5-2", max));
  assert.deepEqual(sent.fields, { thinking: { type: "adaptive" }, output_config: { effort: "max" } });
  assert.equal(sent.text, "Be brief.\n\nHi");

  // Without a model list, or for a model with no fields, the tag says it as before.
  const tag = "<thinking_mode>adaptive</thinking_mode><thinking_effort>max</thinking_effort>\n\nBe brief.\n\nHi";
  assert.deepEqual(firstTurn(request("claude-fable-5-2", max), false), { fields: undefined, text: tag });
  assert.deepEqual(firstTurn(request("claude-sonnet-4-5", max)), { fields: undefined, text: tag });

  // A level Kiro doesn't list stays in the tag, beside the mode it does take.
  const unlisted = firstTurn(request("claude-opus-4-6", { thinking: adaptive, output_config: { effort: "xhigh" } }));
  assert.deepEqual(unlisted.fields, { thinking: { type: "adaptive" } });
  assert.match(unlisted.text, /^<thinking_mode>adaptive<\/thinking_mode><thinking_effort>xhigh<\/thinking_effort>\n\n/);

  // A thinking budget has no field, so its tag stays.
  const budget = firstTurn(request("claude-fable-5-2", { thinking: { type: "enabled", budget_tokens: 8000 } }));
  assert.equal(budget.fields, undefined);
  assert.match(budget.text, /^<thinking_mode>enabled<\/thinking_mode><max_thinking_length>8000<\/max_thinking_length>\n\n/);

  // Nothing asked for, nothing sent.
  assert.deepEqual(firstTurn(request("claude-fable-5-2")), { fields: undefined, text: "Be brief.\n\nHi" });
});

test("CreateResponse carries the fields as one reasoning object", () => {
  const converted = (extra: Partial<MessagesRequest>, model = "claude-fable-5-2") =>
    toCreateResponseRequest(convertRequest(request(model, extra), { modelControls: controls }));
  assert.deepEqual(converted({ thinking: adaptive, output_config: { effort: "max" } }).reasoning, {
    type: "adaptive",
    effort: "max",
  });
  assert.deepEqual(converted({ output_config: { effort: "low" } }).reasoning, { effort: "low" });
  assert.deepEqual(
    converted({ thinking: adaptive, output_config: { effort: "xhigh" } }, "claude-opus-4-6").reasoning,
    { type: "adaptive" },
  );
  assert.equal(Object.hasOwn(converted({}), "reasoning"), false);
});

const perTurn = "a-beta, mid-conversation-output-config-2026-07-01";
const opus = "claude-opus-5-5";
const systemLevel = (effort: string) =>
  ({ role: "system", content: [], output_config: { effort } });

test("Opus 5.5 defaults to medium on both transports and in the tag fallback", () => {
  for (const model of [opus, "claude-opus-5.5", "claude-opus-5-5-20260922"]) {
    const req = request(model, { thinking: adaptive });
    assert.deepEqual(firstTurn(req), {
      fields: { thinking: { type: "adaptive" }, output_config: { effort: "medium" } },
      text: "Be brief.\n\nHi",
    });
    const wire = toCreateResponseRequest(convertRequest(req, { modelControls: controls }));
    assert.deepEqual(wire.reasoning, { type: "adaptive", effort: "medium" });
    assert.match(firstTurn(req, false).text, /<thinking_effort>medium<\/thinking_effort>/);
    assert.equal(req.output_config, undefined);
  }
});

test("Opus 5.5 preserves all explicit levels, explicit budgets and absent thinking", () => {
  for (const effort of ["low", "medium", "high", "xhigh", "max"]) {
    const req = request(opus, { thinking: adaptive, output_config: { effort } });
    assert.equal(fieldEffort(firstTurn(req).fields), effort);
    assert.ok(firstTurn(req, false).text.includes(`<thinking_effort>${effort}</thinking_effort>`));
  }
  assert.equal(firstTurn(request(opus)).fields, undefined);
  assert.equal(firstTurn(request(opus, { thinking: { type: "enabled", budget_tokens: 1234 } })).fields, undefined);
  assert.match(firstTurn(request("claude-opus-5", { thinking: adaptive })).text, /<thinking_effort>high</);
});

test("per-message overrides follow the last applicable system level and leave history untouched", () => {
  const req = request(opus, { thinking: adaptive, output_config: { effort: "medium" } });
  req.messages.push({ role: "assistant", content: "A" }, systemLevel("max"),
    { role: "user", content: "Next" });
  const original = structuredClone(req);
  const active = applyTurnEffort(req, perTurn);
  assert.deepEqual(req, original);
  const body = toCreateResponseRequest(convertRequest(active, { modelControls: controls }));
  assert.deepEqual(body.reasoning, { type: "adaptive", effort: "max" });
  req.messages.push(systemLevel("low"));
  assert.equal(applyTurnEffort(req, perTurn).output_config?.effort, "low");
  req.messages.push({ role: "assistant", content: "B" }, { role: "user", content: "More" });
  assert.equal(applyTurnEffort(req, perTurn).output_config?.effort, "low");
});

test("tool results alone do not start a pending effort change", () => {
  const req = request(opus, { thinking: adaptive });
  req.messages.push(systemLevel("xhigh"), { role: "assistant", content: "A" },
    systemLevel("low"), { role: "user", content: [{ type: "tool_result", content: "done" }] });
  assert.equal(applyTurnEffort(req, perTurn).output_config?.effort, "xhigh");
  req.messages.push({ role: "assistant", content: "B" }, { role: "user", content: [{ type: "text", text: "Continue" }] });
  assert.equal(applyTurnEffort(req, perTurn).output_config?.effort, "low");
});

test("only opted-in structured Opus 5.5 system messages can override effort", () => {
  const req = request(opus, { output_config: { effort: "high" } });
  req.messages.push(systemLevel("max"));
  assert.equal(applyTurnEffort(req).output_config?.effort, "high");
  assert.equal(applyTurnEffort(req, perTurn + "-extra").output_config?.effort, "high");
  assert.equal(applyTurnEffort({ ...req, model: "claude-opus-5" }, perTurn).output_config?.effort, "high");
  assert.equal(applyTurnEffort(req, perTurn).output_config?.effort, "max");
  for (const type of ["disabled", "enabled"]) {
    const fixed = { ...req, thinking: { type, budget_tokens: 1234 } };
    assert.equal(applyTurnEffort(fixed, perTurn), fixed);
  }
  req.messages[1] = systemLevel("invalid");
  assert.equal(applyTurnEffort(req, perTurn).output_config?.effort, "high");
  req.messages[1] = { ...systemLevel("max"), role: "user" };
  assert.equal(applyTurnEffort(req, perTurn).output_config?.effort, "high");
});

test("offline Opus controls follow its observed schema and only apply to a missing catalog", () => {
  const opus = "claude-opus-5.5";
  const fallback = controlsForModel(undefined, opus);
  assert.deepEqual(fallback, catalog.get(opus));
  assert.equal(controlsForModel(new Map(), opus), undefined);
  const limited = { ...fallback, effortLevels: ["medium"] };
  assert.equal(controlsForModel(new Map([[opus, limited]]), opus), limited);
  for (const id of ["claude-opus-4.6", "claude-opus-5.5-other", "other"]) {
    assert.equal(controlsForModel(undefined, id), undefined);
  }
  assert.equal(modelRequestFields(request(opus), fallback), undefined);
  assert.equal(modelRequestFields(request(opus, { thinking: { type: "disabled", budget_tokens: 0 } }), fallback), undefined);
  const high = request(opus, { thinking: adaptive, output_config: { effort: "high" } });
  assert.equal(fieldEffort(modelRequestFields(high, limited)), undefined);
  assert.deepEqual(modelRequestFields({ ...high, output_config: { effort: "unknown" } }, fallback),
    { thinking: { type: "adaptive" } });
});
