// The wire: chat body → Responses request, tool pairing, and the SSE fold.
//
// Each assertion here pins something measured against the real gateway (see
// probe/), not something the code merely happens to do. The frame-level ones
// exist because a wrong frame shape fails mid-stream, where no status code can
// report it and nothing is logged — the worst failure mode to ship.

import test from "node:test"
import assert from "node:assert/strict"

import {
  buildResponsesBody,
  pairTools,
  mapEffort,
  effortOf,
  newSessionId,
  isSessionId,
  createTranslator,
  decodeModels,
  usageCard,
  CLIENT_UA,
  CLIENT_LABEL,
  RESPONSES_PATH,
} from "../lib/omnirush.mjs"
import { classify } from "../lib/chat.mjs"
import { CODES, chatErrorStatus, errorCode } from "../lib/errors.mjs"

test("responses path is the one the gateway serves", () => {
  assert.equal(RESPONSES_PATH, "/omnirush/v1/responses")
  assert.equal(CLIENT_UA, "omnirush", "a versioned omnirush/<x> UA is refused as a lookalike")
  assert.match(CLIENT_LABEL, /^cli\/[0-9][0-9A-Za-z.+-]{0,31}$/)
})

test("session ids match the shape the gateway accepts", () => {
  for (let i = 0; i < 200; i++) {
    const id = newSessionId()
    assert.match(id, /^ses_[A-Za-z0-9]+$/)
    assert.equal(isSessionId(id), true)
  }
  // Measured refusals: empty, a bare prefix, and non-alphanumerics all fail.
  assert.equal(isSessionId(""), false)
  assert.equal(isSessionId("ses_"), false)
  assert.equal(isSessionId("ses_a-b"), false)
  assert.equal(isSessionId("01a22c6a-60a6-7123-9e54-e3e7f34520f9"), false)
})

test("system messages become instructions, not input items", () => {
  const body = buildResponsesBody({
    model: "gpt-6-astra",
    messages: [
      { role: "system", content: "be brief" },
      { role: "user", content: "hi" },
    ],
  })
  assert.equal(body.instructions, "be brief")
  assert.equal(body.input.length, 1)
  assert.deepEqual(body.input[0], { role: "user", content: [{ type: "input_text", text: "hi" }] })
})

test("assistant text is output_text, user text is input_text", () => {
  const body = buildResponsesBody({
    model: "m",
    messages: [
      { role: "user", content: "q" },
      { role: "assistant", content: "a" },
    ],
  })
  assert.equal(body.input[1].content[0].type, "output_text")
})

test("tools are flat, and DSH's map-shaped schema is not rewritten", () => {
  const parameters = {
    type: "object",
    properties: { env: { type: "object", additionalProperties: { type: "string" } } },
    required: ["env"],
  }
  const body = buildResponsesBody({
    model: "m",
    messages: [{ role: "user", content: "hi" }],
    tools: [{ type: "function", function: { name: "run", description: "run it", parameters } }],
  })
  assert.equal(body.tools.length, 1)
  const tool = body.tools[0]
  assert.deepEqual(Object.keys(tool).sort(), ["description", "name", "parameters", "type"])
  assert.equal(tool.type, "function")
  assert.equal(tool.name, "run")
  // The whole point: additionalProperties stays a map, not false.
  assert.deepEqual(tool.parameters.properties.env.additionalProperties, { type: "string" })
  assert.equal(tool.strict, undefined)
})

test("an already-flat tool is passed through", () => {
  const body = buildResponsesBody({
    model: "m",
    messages: [{ role: "user", content: "hi" }],
    tools: [{ type: "function", name: "flat", parameters: { type: "object", properties: {} } }],
  })
  assert.equal(body.tools[0].name, "flat")
})

test("a tool round becomes function_call + function_call_output", () => {
  const body = buildResponsesBody({
    model: "m",
    messages: [
      { role: "user", content: "list files" },
      { role: "assistant", content: "", tool_calls: [{ id: "call_1", type: "function", function: { name: "ls", arguments: '{"p":"."}' } }] },
      { role: "tool", tool_call_id: "call_1", content: "a.txt" },
    ],
  })
  const kinds = body.input.map((item) => item.type ?? item.role)
  assert.deepEqual(kinds, ["user", "function_call", "function_call_output"])
  assert.equal(body.input[1].call_id, "call_1")
  assert.equal(body.input[1].name, "ls")
  assert.equal(body.input[2].call_id, "call_1")
  assert.equal(body.input[2].output, "a.txt")
})

test("the Responses wire carries no bare `tool` role", () => {
  const body = buildResponsesBody({
    model: "m",
    messages: [
      { role: "user", content: "go" },
      { role: "assistant", content: "", tool_calls: [{ id: "c1", function: { name: "t", arguments: "{}" } }] },
      { role: "tool", tool_call_id: "c1", content: "ok" },
    ],
  })
  assert.equal(body.input.some((item) => item.role === "tool"), false)
  assert.equal(body.input.every((item) => item.role !== "tool"), true)
})

test("an orphaned call or result is dropped, not sent", () => {
  const { keepCalls, keepResults } = pairTools([
    { role: "user", content: "go" },
    { role: "assistant", content: "", tool_calls: [
      { id: "kept", function: { name: "a", arguments: "{}" } },
      { id: "orphan", function: { name: "b", arguments: "{}" } },
    ] },
    { role: "tool", tool_call_id: "kept", content: "fine" },
  ])
  assert.equal(keepCalls.has("kept"), true)
  assert.equal(keepCalls.has("orphan"), false, "a call with no result must not go out")
  assert.equal(keepResults.has("kept"), true)
})

test("a result with no matching call is dropped too", () => {
  const body = buildResponsesBody({
    model: "m",
    messages: [
      { role: "user", content: "go" },
      { role: "tool", tool_call_id: "ghost", content: "stray" },
    ],
  })
  assert.equal(body.input.some((item) => item.type === "function_call_output"), false)
})

test("pairing counts each id once, so a duplicate result does not duplicate the call", () => {
  const { keepCalls } = pairTools([
    { role: "assistant", content: "", tool_calls: [{ id: "x", function: { name: "a", arguments: "{}" } }] },
    { role: "tool", tool_call_id: "x", content: "1" },
    { role: "tool", tool_call_id: "x", content: "2" },
  ])
  assert.equal(keepCalls.size, 1)
})

test("effort travels from wherever the client put it", () => {
  assert.equal(effortOf({ reasoning_effort: "high" }), "high")
  assert.equal(effortOf({ reasoningEffort: "xhigh" }), "xhigh")
  assert.equal(effortOf({ reasoning: { effort: "max" } }), "max")
  assert.equal(effortOf({ providerOptions: { openai: { reasoningEffort: "low" } } }), "low")
  assert.equal(effortOf({}), undefined)
  assert.equal(mapEffort("off"), "low")
  assert.equal(mapEffort("ultra"), "max")
  assert.equal(mapEffort("nonsense"), undefined)
})

test("an effort actually reaches the body under reasoning.effort", () => {
  const body = buildResponsesBody({ model: "m", messages: [{ role: "user", content: "x" }], reasoning_effort: "xhigh" })
  assert.deepEqual(body.reasoning, { effort: "xhigh" })
})

test("max_output_tokens and temperature carry over, store stays false", () => {
  const body = buildResponsesBody({
    model: "m",
    messages: [{ role: "user", content: "x" }],
    max_tokens: 512,
    temperature: 0.3,
  })
  assert.equal(body.max_output_tokens, 512)
  assert.equal(body.temperature, 0.3)
  assert.equal(body.store, false)
  assert.equal(body.stream, true)
})

test("an empty conversation still produces one input item", () => {
  const body = buildResponsesBody({ model: "m", messages: [] })
  assert.equal(body.input.length, 1)
})

// ── the SSE fold ─────────────────────────────────────────────────────────────

function run(frames, model = "gpt-6-astra") {
  const translator = createTranslator(model)
  const out = []
  for (const frame of frames) out.push(...translator.accept(frame))
  return { out, tail: translator.close() }
}

test("text deltas become content deltas", () => {
  const { out } = run([
    { type: "response.output_text.delta", delta: "he" },
    { type: "response.output_text.delta", delta: "llo" },
  ])
  assert.equal(out.length, 2)
  assert.equal(out[0].choices[0].delta.content, "he")
  assert.equal(out[1].choices[0].delta.content, "llo")
})

test("reasoning deltas land on reasoning_content, which magpie reads", () => {
  const { out } = run([
    { type: "response.reasoning_summary_text.delta", delta: "think" },
    { type: "response.reasoning_text.delta", delta: "more" },
  ])
  assert.equal(out[0].choices[0].delta.reasoning_content, "think")
  assert.equal(out[1].choices[0].delta.reasoning_content, "more")
})

test("every tool-call fragment carries a string id", () => {
  // The failure this pins: @ai-sdk's accumulator rejects a tool-call-delta
  // without a string id, and it only surfaces mid-stream.
  const { out } = run([
    { type: "response.output_item.added", output_index: 0, item: { type: "function_call", call_id: "call_a", name: "ls" } },
    { type: "response.function_call_arguments.delta", output_index: 0, delta: '{"p"' },
    { type: "response.function_call_arguments.delta", output_index: 0, delta: ':"."}' },
  ])
  const fragments = out.flatMap((chunk) => chunk.choices[0].delta.tool_calls ?? [])
  assert.equal(fragments.length, 3)
  for (const fragment of fragments) {
    assert.equal(typeof fragment.id, "string")
    assert.notEqual(fragment.id, "")
    assert.equal(fragment.id, "call_a")
  }
  const args = fragments.slice(1).map((f) => f.function.arguments).join("")
  assert.equal(args, '{"p":"."}')
})

test("two tool calls keep separate indexes", () => {
  const { out } = run([
    { type: "response.output_item.added", output_index: 0, item: { type: "function_call", call_id: "a", name: "x" } },
    { type: "response.output_item.added", output_index: 1, item: { type: "function_call", call_id: "b", name: "y" } },
    { type: "response.function_call_arguments.delta", output_index: 1, delta: "{}" },
    { type: "response.function_call_arguments.delta", output_index: 0, delta: "{}" },
  ])
  const indexes = out.slice(2).map((chunk) => chunk.choices[0].delta.tool_calls[0].index)
  assert.deepEqual(indexes, [1, 0])
})

test("a completed response carries usage and a finish reason", () => {
  const { tail } = run([
    { type: "response.output_text.delta", delta: "hi" },
    { type: "response.completed", response: { status: "completed", usage: { input_tokens: 11, output_tokens: 5, output_tokens_details: { reasoning_tokens: 2 } } } },
  ])
  const finish = tail[0]
  assert.equal(finish.choices[0].finish_reason, "stop")
  assert.equal(finish.usage.prompt_tokens, 11)
  assert.equal(finish.usage.completion_tokens, 5)
  assert.equal(finish.usage.total_tokens, 16)
  assert.equal(finish.usage.completion_tokens_details.reasoning_tokens, 2)
  assert.equal(tail[tail.length - 1], "[DONE]")
})

test("a tool round finishes as tool_calls", () => {
  const { tail } = run([
    { type: "response.output_item.added", output_index: 0, item: { type: "function_call", call_id: "c", name: "t" } },
  ])
  assert.equal(tail[0].choices[0].finish_reason, "tool_calls")
})

test("hitting the output ceiling maps to length", () => {
  const { tail } = run([
    { type: "response.incomplete", response: { status: "incomplete", incomplete_details: { reason: "max_output_tokens" } } },
  ])
  assert.equal(tail[0].choices[0].finish_reason, "length")
})

test("an upstream error frame throws instead of ending the stream as success", () => {
  const translator = createTranslator("m")
  assert.throws(
    () => translator.accept({ type: "error", detail: "official_client_required", error: { code: "omnirush.ai", message: "This client is not supported." } }),
    (error) => error.code === CODES.upstreamError && error.detail === "official_client_required",
  )
})

test("a failed response throws too", () => {
  const translator = createTranslator("m")
  assert.throws(
    () => translator.accept({ type: "response.failed", response: { error: { code: "server_error", message: "boom" } } }),
    (error) => /boom/.test(error.message),
  )
})

// ── error classification ─────────────────────────────────────────────────────

test("maintenance is retryable, never a sign-in problem", () => {
  const error = classify(200, "maintenance", "OmniRush is under maintenance until further notice.")
  assert.equal(error.code, CODES.upstreamUnavailable)
  assert.equal(chatErrorStatus(error), 503)
  assert.notEqual(chatErrorStatus(error), 401)
})

test("the client gate does not bench the account", () => {
  const error = classify(403, "official_client_required", "This client is not supported.")
  assert.equal(chatErrorStatus(error), 502)
  assert.notEqual(chatErrorStatus(error), 401)
  assert.equal(error.detail, "official_client_required")
})

test("client_not_allowed is the same refusal and the same handling", () => {
  const error = classify(403, "client_not_allowed", "nope")
  assert.equal(chatErrorStatus(error), 502)
})

test("a real 401 is a sign-in problem", () => {
  const error = classify(401, "device_token_invalid", "bad token")
  assert.equal(error.code, CODES.sessionExpired)
  assert.equal(chatErrorStatus(error), 401)
  assert.equal(errorCode(error), CODES.sessionExpired)
})

test("404 is only for a missing model", () => {
  const missing = classify(404, "model_not_found", "no such model")
  assert.equal(missing.code, CODES.modelNotFound)
  assert.equal(chatErrorStatus(missing), 404)
  // The endpoint itself missing is a different thing and must not read as a
  // broken model.
  const endpoint = classify(404, "unsupported_model_endpoint", "unsupported_model_endpoint")
  assert.equal(chatErrorStatus(endpoint), 404)
  assert.equal(endpoint.code, CODES.modelNotFound)
})

test("429 carries a retry hint", () => {
  const error = classify(429, "rate_limited", "slow down")
  assert.equal(error.code, CODES.rateLimited)
  assert.equal(chatErrorStatus(error), 429)
  assert.ok(error.retryAfterMs > 0)
})

test("5xx stays 5xx", () => {
  for (const status of [500, 502, 503, 504]) {
    const error = classify(status, "", `upstream ${status}`)
    assert.equal(chatErrorStatus(error), status >= 500 ? status : 502)
  }
})

test("a schema refusal is 400, so retrying is not attempted", () => {
  const error = classify(422, "invalid_request_error", "messages[0].content[0] contains unsupported field")
  assert.equal(chatErrorStatus(error), 400)
  assert.equal(error.code, CODES.invalidRequest)
})

// ── catalog ──────────────────────────────────────────────────────────────────

const CATALOG = {
  object: "list",
  data: [
    {
      id: "gpt-6-astra",
      display_name: "GPT 6.2 Astra",
      status: "active",
      reasoning_levels: ["low", "high", "xhigh", "max"],
      limits: { context: 400000, output: 128000 },
      capabilities: { reasoning: true, tool_call: true, image_input: true },
      family: "OpenAI",
    },
    { id: "retired", display_name: "Gone", status: "retired" },
    { id: "gpt-6-astra", display_name: "dup" },
    { id: "" },
    { id: "no-limits" },
  ],
}

test("the catalog drops retired and duplicate entries", () => {
  const models = decodeModels(CATALOG)
  assert.deepEqual(models.map((m) => m.id), ["gpt-6-astra", "no-limits"])
})

test("a model with no limits reports 0, not a guessed window", () => {
  const models = decodeModels(CATALOG)
  const bare = models.find((m) => m.id === "no-limits")
  assert.equal(bare.context, 0)
  assert.equal(bare.output, 0)
  // No reasoning_levels and no capability flag: no effort picker to show.
  assert.equal(bare.reasoning, false)
  assert.deepEqual(bare.levels, [])
})

test("effort levels are carried through, in the gateway's own names", () => {
  const astra = decodeModels(CATALOG).find((m) => m.id === "gpt-6-astra")
  assert.deepEqual(astra.levels, ["low", "high", "xhigh", "max"])
  assert.equal(astra.context, 400000)
  assert.equal(astra.image, true)
})

// ── quota ────────────────────────────────────────────────────────────────────

const ME = {
  id: "01a182d3-c85d-78d1-9e5b-0b4335bfb276",
  email: "user@example.com",
  usage: {
    token_limit: 10500000,
    used_tokens: 2000000,
    remaining_tokens: 8500000,
    resets_at: "2026-12-13T00:00:00Z",
    day: { allowance: 10000000, used: 2000000, resets_at: "2026-12-13T00:00:00Z" },
    week: { limit: 70000000, used: 3500000, resets_at: "2026-12-14T00:00:00Z" },
    pot: { balance: 500000, credited: 500000 },
  },
}

test("the usage card carries a real used on every routable window", () => {
  const card = usageCard(ME)
  const routable = card.windows.filter((w) => w.aside !== true && w.used !== undefined)
  assert.ok(routable.length >= 1, "an account with no routable window disappears from magpie's router")
  for (const window of card.windows) {
    if (window.textOnly === true) continue
    assert.equal(typeof window.used, "number")
    assert.ok(Number.isFinite(window.used))
  }
})

test("the day window percentage is used/allowance, not a fake 100%", () => {
  const card = usageCard(ME)
  const day = card.windows.find((w) => w.name === "今日 token")
  assert.equal(day.used, 20)
  assert.equal(day.amount, 2000000)
  assert.equal(day.limit, 10000000)
  assert.equal(day.resetsAt, "2026-12-13T00:00:00.000Z")
  assert.equal(day.span, 86400)
})

test("the bonus pot is text-only, because it has no ceiling", () => {
  const card = usageCard(ME)
  const pot = card.windows.find((w) => w.name === "奖励池")
  assert.equal(pot.textOnly, true)
  assert.equal(pot.used, undefined)
  assert.equal(pot.aside, undefined, "the pot is text, not an aside window: aside windows are skipped by routing too")
  assert.match(pot.display, /tokens/)
})

test("resetsAt is ISO, so magpie parses it", () => {
  const card = usageCard(ME)
  for (const window of card.windows) {
    if (window.resetsAt === undefined) continue
    assert.equal(new Date(window.resetsAt).toISOString(), window.resetsAt)
  }
})

test("an account with only the aggregate fields still gets a window", () => {
  const card = usageCard({ usage: { token_limit: 1000, used_tokens: 250, remaining_tokens: 750 } })
  assert.equal(card.windows.length, 1)
  assert.equal(card.windows[0].used, 25)
})

test("a card with nothing to show says so instead of showing a fake 0%", () => {
  const card = usageCard({})
  assert.equal(card.windows.length, 0)
  assert.equal(typeof card.error, "string")
  assert.ok(card.error.length > 0)
})

test("the card names the account", () => {
  assert.equal(usageCard(ME).user, "user@example.com")
})
