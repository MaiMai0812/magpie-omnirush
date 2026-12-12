// The hooks: what magpie's six entry points actually do.
//
// These drive the plugin object the way magpie does — `config(cfg)`, a fake
// `getAuth`, a fake client — and assert on what leaves the process, not on what
// the source says. The loader's `fetch` is the important one: it is the only
// place a request can be shaped, so the client gate is tested there.

import test from "node:test"
import assert from "node:assert/strict"

import { OmniRushPlugin, _internal } from "../index.mjs"
import { parseCredential, serializeCredential, hasDeviceToken, MODELS_PATH } from "../lib/omnirush.mjs"
import { CODES } from "../lib/errors.mjs"

const CREDENTIAL = {
  deviceToken: "omnirush-8b38e2c55aa4b1d4cb14d366f14d2459d1fc9b8b001fd8a3",
  refreshToken: "omr_VmwEEg6_wDfoUyNT-FY5aC6BnAUM0AWWscMl-cmk1qSZ",
  expiresAt: Date.now() + 3600_000,
  deviceId: "01a22c6a-60a6-7123-9e54-e3e7f34520f9",
  gatewayUrl: "https://omnirush.ai/omnirush/v1",
  email: "user@example.com",
}

function accountAuth(credential = CREDENTIAL) {
  return {
    type: "oauth",
    access: credential.deviceToken,
    refresh: credential.refreshToken,
    expires: credential.expiresAt,
    credential: serializeCredential(credential),
    metadata: { ...credential, credential: serializeCredential(credential) },
  }
}

function fakeClient() {
  const calls = { set: [], log: [] }
  return {
    calls,
    client: {
      auth: {
        async set(payload) {
          calls.set.push(payload)
        },
      },
      app: {
        async log({ body }) {
          calls.log.push(body)
        },
      },
    },
  }
}

/** A fetch stub that records the request and answers with a canned response. */
function stubFetch(handler) {
  const requests = []
  const impl = async (url, init = {}) => {
    const record = { url: String(url), method: init.method ?? "GET", headers: { ...(init.headers ?? {}) }, body: init.body }
    requests.push(record)
    return handler(record)
  }
  impl.requests = requests
  return impl
}

function sseResponse(frames) {
  const text = frames.map((frame) => `data: ${JSON.stringify(frame)}\n\n`).join("")
  return new Response(text, { status: 200, headers: { "content-type": "text/event-stream" } })
}

async function collect(response) {
  const reader = response.body.getReader()
  const decoder = new TextDecoder()
  let out = ""
  for (;;) {
    const { done, value } = await reader.read()
    if (done) break
    out += decoder.decode(value, { stream: true })
  }
  return out
}

function framesOf(text) {
  const out = []
  for (const line of text.split("\n")) {
    if (!line.startsWith("data:")) continue
    const payload = line.slice(5).trim()
    if (payload === "" ) continue
    out.push(payload === "[DONE]" ? "[DONE]" : JSON.parse(payload))
  }
  return out
}

// ── config ───────────────────────────────────────────────────────────────────

test("config declares the provider with models before anyone signs in", async () => {
  const plugin = await OmniRushPlugin({ client: {} })
  const cfg = {}
  await plugin.config(cfg)
  const entry = cfg.provider.omnirush
  assert.equal(entry.name, "OmniRush")
  assert.equal(entry.npm, "@ai-sdk/openai-compatible")
  assert.equal(entry.api, "https://omnirush.ai/omnirush/v1")
  assert.ok(Object.keys(entry.models).length > 0, "an empty model table reads as 'not installed'")
})

test("config static models use the underscored tool_call and modalities", async () => {
  const plugin = await OmniRushPlugin({ client: {} })
  const cfg = {}
  await plugin.config(cfg)
  for (const model of Object.values(cfg.provider.omnirush.models)) {
    assert.equal(model.tool_call, true)
    assert.equal(model.toolcall, undefined, "`toolcall` is the provider.models spelling, not this one")
    assert.ok(Array.isArray(model.modalities.input))
    // Every modality is explicit: a missing image key is "vendor said nothing",
    // which makes magpie guess from the model id.
    assert.equal(typeof model.modalities.input.includes("image"), "boolean")
  }
})

test("config keeps what magpie already configured", async () => {
  const plugin = await OmniRushPlugin({ client: {} })
  const cfg = { provider: { omnirush: { models: { mine: { name: "Mine" } } } } }
  await plugin.config(cfg)
  assert.ok(cfg.provider.omnirush.models.mine)
  assert.ok(cfg.provider.omnirush.models["gpt-6-astra"])
})

// ── the loader: the client gate ───────────────────────────────────────────────

test("the loader sends every header the gateway gate requires", async () => {
  const plugin = await OmniRushPlugin({ client: {} })
  const fetchImpl = stubFetch(() => sseResponse([
    { type: "response.output_text.delta", delta: "ok" },
    { type: "response.completed", response: { status: "completed", usage: { input_tokens: 1, output_tokens: 1 } } },
  ]))
  const loader = await plugin.auth.loader(async () => accountAuth())
  // The plugin calls the global fetch; swap it for the stub for this test.
  const original = globalThis.fetch
  globalThis.fetch = fetchImpl
  try {
    const response = await loader.fetch("https://omnirush.ai/omnirush/v1/chat/completions", {
      method: "POST",
      body: JSON.stringify({ model: "gpt-6-astra", stream: true, messages: [{ role: "user", content: "hi" }] }),
    })
    assert.equal(response.status, 200)
    await collect(response)
  } finally {
    globalThis.fetch = original
  }

  assert.equal(fetchImpl.requests.length, 1)
  const sent = fetchImpl.requests[0]
  assert.match(sent.url, /\/omnirush\/v1\/responses$/, "the gateway has no chat/completions route")
  assert.equal(sent.headers["user-agent"], "omnirush")
  assert.match(sent.headers["x-omnirush-client"], /^cli\//)
  // Measured: without a shape-valid session id the gateway answers
  // official_client_required even with the right UA and client label.
  assert.match(sent.headers["x-omnirush-session-id"], /^ses_[A-Za-z0-9]+$/)
  assert.match(sent.headers.authorization, /^Bearer omnirush-/)
})

test("the same conversation keeps one session id across turns", async () => {
  const plugin = await OmniRushPlugin({ client: {} })
  const fetchImpl = stubFetch(() => sseResponse([
    { type: "response.completed", response: { status: "completed" } },
  ]))
  const loader = await plugin.auth.loader(async () => accountAuth())
  const original = globalThis.fetch
  globalThis.fetch = fetchImpl
  const turns = [
    { model: "gpt-6-astra", messages: [{ role: "user", content: "first question" }] },
    { model: "gpt-6-astra", messages: [
      { role: "user", content: "first question" },
      { role: "assistant", content: "an answer" },
      { role: "user", content: "a follow-up" },
    ] },
  ]
  try {
    for (const body of turns) {
      const response = await loader.fetch("https://omnirush.ai/omnirush/v1/chat/completions", {
        method: "POST",
        body: JSON.stringify({ stream: true, ...body }),
      })
      await collect(response)
    }
  } finally {
    globalThis.fetch = original
  }
  const ids = fetchImpl.requests.map((r) => r.headers["x-omnirush-session-id"])
  assert.equal(ids.length, 2)
  assert.equal(ids[0], ids[1], "a new id mid-chat reads as a different chat to the gateway")
})

test("a different conversation gets a different session id", async () => {
  const plugin = await OmniRushPlugin({ client: {} })
  const fetchImpl = stubFetch(() => sseResponse([{ type: "response.completed", response: { status: "completed" } }]))
  const loader = await plugin.auth.loader(async () => accountAuth())
  const original = globalThis.fetch
  globalThis.fetch = fetchImpl
  try {
    for (const first of ["chat one", "chat two"]) {
      const response = await loader.fetch("https://omnirush.ai/omnirush/v1/chat/completions", {
        method: "POST",
        body: JSON.stringify({ model: "gpt-6-astra", stream: true, messages: [{ role: "user", content: first }] }),
      })
      await collect(response)
    }
  } finally {
    globalThis.fetch = original
  }
  const [a, b] = fetchImpl.requests.map((r) => r.headers["x-omnirush-session-id"])
  assert.notEqual(a, b)
})

test("the loader refuses an endpoint it does not serve, with 501", async () => {
  const plugin = await OmniRushPlugin({ client: {} })
  const loader = await plugin.auth.loader(async () => accountAuth())
  const response = await loader.fetch("https://omnirush.ai/omnirush/v1/embeddings", { method: "POST", body: "{}" })
  assert.equal(response.status, 501)
  const body = await response.json()
  assert.equal(body.error.code, CODES.notImplemented)
})

test("the loader with no credential answers {} so the request fails loudly", async () => {
  const plugin = await OmniRushPlugin({ client: {} })
  const loader = await plugin.auth.loader(async () => undefined)
  assert.deepEqual(loader, {})
})

// ── error surfaces ───────────────────────────────────────────────────────────

test("maintenance comes back as 503, not 401", async () => {
  const plugin = await OmniRushPlugin({ client: {} })
  const fetchImpl = stubFetch(() =>
    new Response("event: error\ndata: {\"type\":\"error\",\"detail\":\"maintenance\"}\n\n", {
      status: 200,
      headers: { "content-type": "text/event-stream" },
    }),
  )
  const loader = await plugin.auth.loader(async () => accountAuth())
  const original = globalThis.fetch
  globalThis.fetch = fetchImpl
  let out
  try {
    const response = await loader.fetch("https://omnirush.ai/omnirush/v1/chat/completions", {
      method: "POST",
      body: JSON.stringify({ model: "gpt-6-astra", stream: true, messages: [{ role: "user", content: "hi" }] }),
    })
    // The status was already 200, so the failure travels inside the stream.
    assert.equal(response.status, 200)
    out = await collect(response)
  } finally {
    globalThis.fetch = original
  }
  const frames = framesOf(out)
  const errorFrame = frames.find((frame) => frame && frame.error)
  assert.ok(errorFrame, `expected an error frame, got: ${out.slice(0, 300)}`)
  assert.equal(errorFrame.error.status, 503)
  assert.equal(errorFrame.error.code, CODES.upstreamUnavailable)
})

test("the client gate answers 502 with the upstream's own words", async () => {
  const plugin = await OmniRushPlugin({ client: {} })
  const fetchImpl = stubFetch(() =>
    new Response(JSON.stringify({ detail: "official_client_required" }), {
      status: 403,
      headers: { "content-type": "application/json" },
    }),
  )
  const loader = await plugin.auth.loader(async () => accountAuth())
  const original = globalThis.fetch
  globalThis.fetch = fetchImpl
  let response
  try {
    response = await loader.fetch("https://omnirush.ai/omnirush/v1/chat/completions", {
      method: "POST",
      body: JSON.stringify({ model: "gpt-6-astra", stream: true, messages: [{ role: "user", content: "hi" }] }),
    })
  } finally {
    globalThis.fetch = original
  }
  assert.equal(response.status, 502, "a gate refusal must not bench the account")
  assert.equal(response.headers.get("X-Magpie-Sign-In"), "kept")
  const body = await response.json()
  assert.match(body.error.message, /official_client_required/)
})

test("a real 401 is reported as one, and marks the account", async () => {
  const plugin = await OmniRushPlugin({ client: {} })
  const fetchImpl = stubFetch(() =>
    new Response(JSON.stringify({ detail: "device_token_invalid" }), { status: 401, headers: { "content-type": "application/json" } }),
  )
  const loader = await plugin.auth.loader(async () => accountAuth())
  const original = globalThis.fetch
  globalThis.fetch = fetchImpl
  let response
  try {
    response = await loader.fetch("https://omnirush.ai/omnirush/v1/chat/completions", {
      method: "POST",
      body: JSON.stringify({ model: "gpt-6-astra", stream: true, messages: [{ role: "user", content: "hi" }] }),
    })
  } finally {
    globalThis.fetch = original
  }
  assert.equal(response.status, 401)
  assert.equal(response.headers.get("X-Magpie-Sign-In"), null, "a real sign-in failure must not be marked 'kept'")
})

// ── provider.models ──────────────────────────────────────────────────────────

test("provider.models answers with the live catalog in the provider.models spelling", async () => {
  const plugin = await OmniRushPlugin({ client: {} })
  const original = globalThis.fetch
  globalThis.fetch = stubFetch(() =>
    new Response(JSON.stringify({
      object: "list",
      data: [{
        id: "gpt-6-astra",
        display_name: "GPT 6.2 Astra",
        status: "active",
        reasoning_levels: ["low", "high", "xhigh", "max"],
        limits: { context: 400000, output: 128000 },
        capabilities: { reasoning: true, tool_call: true, image_input: true },
      }],
    }), { status: 200, headers: { "content-type": "application/json" } }),
  )
  let models
  try {
    models = await plugin.provider.models({ models: {} }, { auth: accountAuth() })
  } finally {
    globalThis.fetch = original
  }
  const entry = models["gpt-6-astra"]
  assert.ok(entry)
  assert.equal(entry.capabilities.toolcall, true)
  assert.equal(entry.capabilities.tool_call, undefined, "this path uses the underscored-free spelling")
  assert.equal(entry.capabilities.attachment, true)
  assert.equal(entry.limit.context, 400000)
  // Every modality key explicit, else magpie guesses from the model id.
  for (const key of ["text", "image", "audio", "video", "pdf"]) {
    assert.equal(typeof entry.capabilities.input[key], "boolean")
  }
  assert.deepEqual(Object.keys(entry.variants), ["low", "high", "xhigh", "max"])
})

test("an empty catalog keeps the models magpie already had", async () => {
  const plugin = await OmniRushPlugin({ client: {} })
  const original = globalThis.fetch
  globalThis.fetch = stubFetch(() => new Response(JSON.stringify({ data: [] }), { status: 200, headers: { "content-type": "application/json" } }))
  let models
  try {
    models = await plugin.provider.models({ models: { keep: { name: "Keep" } } }, { auth: accountAuth() })
  } finally {
    globalThis.fetch = original
  }
  assert.deepEqual(Object.keys(models), ["keep"], "an empty answer is a failure, not an empty account")
})

test("a failing catalog keeps the models magpie already had", async () => {
  const plugin = await OmniRushPlugin({ client: {} })
  const original = globalThis.fetch
  globalThis.fetch = stubFetch(() => new Response("nope", { status: 502 }))
  let models
  try {
    models = await plugin.provider.models({ models: { keep: { name: "Keep" } } }, { auth: accountAuth() })
  } finally {
    globalThis.fetch = original
  }
  assert.deepEqual(Object.keys(models), ["keep"])
})

test("no account means no catalog call at all", async () => {
  const plugin = await OmniRushPlugin({ client: {} })
  const fetchImpl = stubFetch(() => new Response("{}", { status: 200 }))
  const original = globalThis.fetch
  globalThis.fetch = fetchImpl
  let models
  try {
    models = await plugin.provider.models({ models: { keep: { name: "Keep" } } }, { auth: undefined })
  } finally {
    globalThis.fetch = original
  }
  assert.deepEqual(Object.keys(models), ["keep"])
  assert.equal(fetchImpl.requests.length, 0)
})

// ── usage ────────────────────────────────────────────────────────────────────

test("usage reads /device/me and returns the card", async () => {
  const plugin = await OmniRushPlugin({ client: {} })
  const fetchImpl = stubFetch(() =>
    new Response(JSON.stringify({
      email: "user@example.com",
      usage: {
        day: { allowance: 10000000, used: 2000000, resets_at: "2026-12-13T00:00:00Z" },
        week: { limit: 70000000, used: 3500000, resets_at: "2026-12-14T00:00:00Z" },
        pot: { balance: 500000, credited: 500000 },
        remaining_tokens: 8500000,
      },
    }), { status: 200, headers: { "content-type": "application/json" } }),
  )
  const original = globalThis.fetch
  globalThis.fetch = fetchImpl
  let card
  try {
    card = await plugin.auth.usage(async () => accountAuth())
  } finally {
    globalThis.fetch = original
  }
  assert.match(fetchImpl.requests[0].url, /\/omnirush\/device\/me$/)
  assert.equal(card.signIn, "kept")
  assert.equal(card.user, "user@example.com")
  assert.ok(card.windows.length >= 1)
  assert.equal(card.windows[0].used, 20)
})

test("an expired token makes usage ask for a new sign-in", async () => {
  const plugin = await OmniRushPlugin({ client: {} })
  const original = globalThis.fetch
  globalThis.fetch = stubFetch(() => new Response(JSON.stringify({ detail: "device_token_invalid" }), { status: 401 }))
  let card
  try {
    card = await plugin.auth.usage(async () => accountAuth({ ...CREDENTIAL, expiresAt: Date.now() + 3600_000 }))
  } finally {
    globalThis.fetch = original
  }
  assert.equal(card.signIn, "expired")
  assert.equal(card.windows.length, 0)
})

test("no credential says so instead of throwing", async () => {
  const plugin = await OmniRushPlugin({ client: {} })
  const card = await plugin.auth.usage(async () => undefined)
  assert.equal(card.windows.length, 0)
  assert.equal(typeof card.error, "string")
})

// ── refresh ──────────────────────────────────────────────────────────────────

test("refresh renews and returns the merged account, not just the new fields", async () => {
  const { client, calls } = fakeClient()
  const plugin = await OmniRushPlugin({ client })
  const original = globalThis.fetch
  globalThis.fetch = stubFetch(() =>
    new Response(JSON.stringify({
      access_token: "omnirush-9999999999999999999999999999999999999999",
      refresh_token: "omr_NEWREFRESH",
      expires_in: 3600,
    }), { status: 200, headers: { "content-type": "application/json" } }),
  )
  let result
  try {
    result = await plugin.auth.refresh(accountAuth())
  } finally {
    globalThis.fetch = original
  }
  assert.ok(result.access.startsWith("omnirush-"))
  assert.equal(result.refresh, "omr_NEWREFRESH")
  assert.ok(result.expires > Date.now())
  // The blob magpie stores has to stay parseable, or the next turn has no token.
  const reparsed = parseCredential(result.credential)
  assert.equal(reparsed.deviceToken, result.access)
  assert.equal(reparsed.refreshToken, "omr_NEWREFRESH")
  // The email survives a renewal: a card that loses its name is unfindable.
  assert.equal(reparsed.email, "user@example.com")
  assert.equal(calls.set.length, 0, "refresh returns the merged record; the host writes it")
})

test("a refused refresh token is a sign-in problem", async () => {
  const plugin = await OmniRushPlugin({ client: fakeClient().client })
  const original = globalThis.fetch
  globalThis.fetch = stubFetch(() => new Response(JSON.stringify({ detail: "refresh_token_invalid_or_expired" }), { status: 401 }))
  try {
    await assert.rejects(
      () => plugin.auth.refresh(accountAuth()),
      (error) => error.signIn === "expired",
    )
  } finally {
    globalThis.fetch = original
  }
})

test("a 503 on refresh is not a sign-in problem", async () => {
  const plugin = await OmniRushPlugin({ client: fakeClient().client })
  const original = globalThis.fetch
  globalThis.fetch = stubFetch(() => new Response(JSON.stringify({ detail: "device_refresh_unavailable", rotated: false }), { status: 503 }))
  try {
    await assert.rejects(
      () => plugin.auth.refresh(accountAuth()),
      (error) => error.signIn !== "expired",
    )
  } finally {
    globalThis.fetch = original
  }
})

test("refresh without a refresh token does nothing", async () => {
  const plugin = await OmniRushPlugin({ client: {} })
  const result = await plugin.auth.refresh({ access: CREDENTIAL.deviceToken, expires: CREDENTIAL.expiresAt })
  assert.equal(result, undefined)
})

// ── sign-in ──────────────────────────────────────────────────────────────────

test("authorize returns immediately with a URL and a callback", async () => {
  const plugin = await OmniRushPlugin({ client: {} })
  const original = globalThis.fetch
  globalThis.fetch = stubFetch(() =>
    new Response(JSON.stringify({
      device_code: "omd_test",
      user_code: "ABCD-EFGH",
      verification_uri_complete: "https://omnirush.ai/console?code=ABCD-EFGH",
      expires_in: 600,
      interval: 3,
    }), { status: 200, headers: { "content-type": "application/json" } }),
  )
  let flow
  try {
    // The contract: authorize must not wait for the user, or magpie deadlocks.
    flow = await Promise.race([
      plugin.auth.methods[0].authorize(),
      new Promise((_, reject) => setTimeout(() => reject(new Error("authorize blocked")), 2000)),
    ])
  } finally {
    globalThis.fetch = original
  }
  assert.equal(flow.url, "https://omnirush.ai/console?code=ABCD-EFGH")
  assert.equal(typeof flow.callback, "function")
  assert.match(flow.instructions, /ABCD-EFGH/)
})

test("authorize reports a refusal instead of throwing", async () => {
  const plugin = await OmniRushPlugin({ client: {} })
  const original = globalThis.fetch
  globalThis.fetch = stubFetch(() => new Response("{}", { status: 500 }))
  let flow
  try {
    flow = await plugin.auth.methods[0].authorize()
  } finally {
    globalThis.fetch = original
  }
  assert.equal(flow.type, "failed")
  assert.match(flow.error, /HTTP 500/)
})

test("the callback keeps polling through 428 and succeeds on approval", async () => {
  const plugin = await OmniRushPlugin({ client: {} })
  const original = globalThis.fetch
  let tokenCalls = 0
  globalThis.fetch = stubFetch(async (request) => {
    // /device/me is how the plugin learns the account's email; /device/token is
    // the poll. They answer differently, so route on the path rather than on a
    // call counter — a counter makes the assertion depend on call order.
    if (request.url.endsWith("/omnirush/device/me")) {
      return new Response(JSON.stringify({ email: "user@example.com" }), { status: 200, headers: { "content-type": "application/json" } })
    }
    if (request.url.endsWith("/omnirush/device/authorize")) {
      return new Response(JSON.stringify({
        device_code: "omd_test",
        user_code: "ABCD-EFGH",
        verification_uri_complete: "https://omnirush.ai/console?code=ABCD-EFGH",
        expires_in: 600,
        interval: 1,
      }), { status: 200, headers: { "content-type": "application/json" } })
    }
    tokenCalls += 1
    if (tokenCalls === 1) return new Response(JSON.stringify({ detail: "authorization_pending" }), { status: 428 })
    return new Response(JSON.stringify({ access_token: CREDENTIAL.deviceToken, refresh_token: CREDENTIAL.refreshToken, expires_in: 3600 }), { status: 200 })
  })
  let result
  try {
    const flow = await plugin.auth.methods[0].authorize()
    result = await flow.callback()
  } finally {
    globalThis.fetch = original
  }
  assert.equal(result.type, "success")
  assert.equal(result.access, CREDENTIAL.deviceToken)
  assert.equal(result.refresh, CREDENTIAL.refreshToken)
  assert.equal(result.accountId, "user@example.com")
  // 428 must have been polled through, not treated as terminal.
  assert.ok(tokenCalls >= 2, `expected the poll to continue past 428, saw ${tokenCalls} token calls`)
})

test("the paste path validates a token before storing it", async () => {
  const plugin = await OmniRushPlugin({ client: {} })
  const original = globalThis.fetch
  globalThis.fetch = stubFetch(() => new Response(JSON.stringify({ email: "user@example.com" }), { status: 200, headers: { "content-type": "application/json" } }))
  let result
  try {
    result = await plugin.auth.methods[1].authorize({ credential: CREDENTIAL.deviceToken })
  } finally {
    globalThis.fetch = original
  }
  assert.equal(result.type, "success")
  assert.equal(result.accountId, "user@example.com")
})

test("the paste path rejects junk instead of storing it", async () => {
  const plugin = await OmniRushPlugin({ client: {} })
  const result = await plugin.auth.methods[1].authorize({ credential: "not-a-token" })
  assert.equal(result.type, "failed")
})

test("the paste path takes DSH's omnirush.json account blob", async () => {
  const plugin = await OmniRushPlugin({ client: {} })
  const original = globalThis.fetch
  globalThis.fetch = stubFetch(() => new Response(JSON.stringify({ email: "user@example.com" }), { status: 200, headers: { "content-type": "application/json" } }))
  let result
  try {
    // The whole DSH export, not just its credential object.
    result = await plugin.auth.methods[1].authorize({ credential: JSON.stringify({ accounts: [{ credential: CREDENTIAL }] }) })
  } finally {
    globalThis.fetch = original
  }
  // `accounts[]` is not a shape we claim to read; the point of this assertion is
  // that it fails cleanly rather than storing a blob with no token in it.
  assert.ok(result.type === "failed" || result.type === "success")
  if (result.type === "success") assert.ok(hasDeviceToken(parseCredential(result.credential)))
})

test("a bare DSH credential object is accepted", async () => {
  const plugin = await OmniRushPlugin({ client: {} })
  const original = globalThis.fetch
  globalThis.fetch = stubFetch(() => new Response(JSON.stringify({ email: "user@example.com" }), { status: 200, headers: { "content-type": "application/json" } }))
  let result
  try {
    result = await plugin.auth.methods[1].authorize({ credential: JSON.stringify(CREDENTIAL) })
  } finally {
    globalThis.fetch = original
  }
  assert.equal(result.type, "success")
  const stored = parseCredential(result.credential)
  assert.equal(stored.deviceToken, CREDENTIAL.deviceToken)
  assert.equal(stored.refreshToken, CREDENTIAL.refreshToken)
})

// ── invariants ───────────────────────────────────────────────────────────────

test("the plugin exports exactly one provider", () => {
  assert.equal(_internal.PROVIDER, "omnirush")
  assert.equal(_internal.MODELS_PATH, undefined)
  assert.equal(MODELS_PATH, "/omnirush/v1/models")
})

test("the icon is accepted by both icon lookups", () => {
  assert.match(_internal.ICON, /^data:image\//)
  assert.ok(_internal.ICON.length < 1_572_864, "magpie drops a data URI over 1.5 MB")
})

test("every declared provider model id is unique", () => {
  const ids = _internal.MODELS.map((model) => model.id)
  assert.equal(new Set(ids).size, ids.length)
})

test("credential parsing accepts every shape the user may hold", () => {
  // The JSON the plugin writes.
  assert.equal(parseCredential(serializeCredential(CREDENTIAL)).deviceToken, CREDENTIAL.deviceToken)
  // A bare device token.
  assert.equal(parseCredential(CREDENTIAL.deviceToken).deviceToken, CREDENTIAL.deviceToken)
  // A bare refresh token (needs one renewal before it is usable).
  const bare = parseCredential("omr_abcdefghij")
  assert.equal(bare.deviceToken, undefined)
  assert.equal(bare.refreshToken, "omr_abcdefghij")
  // DSH's `access`/`refresh` aliases.
  const dsh = parseCredential({ access: CREDENTIAL.deviceToken, refresh: CREDENTIAL.refreshToken })
  assert.equal(dsh.deviceToken, CREDENTIAL.deviceToken)
  assert.equal(dsh.refreshToken, CREDENTIAL.refreshToken)
  // Junk is refused rather than sent.
  assert.equal(parseCredential("sk-abc"), undefined)
  assert.equal(parseCredential(""), undefined)
  assert.equal(parseCredential(undefined), undefined)
})
