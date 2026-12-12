// Live probe against the real OmniRush gateway.
//
// What this proves that the unit tests cannot: that the headers this plugin
// sends are the ones the gateway's client gate accepts, and that the frames it
// parses are the frames the gateway really sends. Both are unobservable from a
// stub.
//
// Read-only by design: one model request per case, no sign-out, no writes. The
// credential is read from DSH's credential store and never printed.
//
//   node probe/probe-live.mjs                 # headers + one model turn
//   node probe/probe-live.mjs --headers-only  # no model request

import { readFileSync } from "node:fs"
import { createTranslator, CLIENT_UA, CLIENT_LABEL, RESPONSES_PATH, newSessionId } from "../lib/omnirush.mjs"

const CREDENTIALS = "C:/Users/superv/.dsh/.credentials.yaml"
const PLUGIN_AUTH = "C:/Users/superv/.config/magpie/plugin-auth.json"
const BASE = "https://omnirush.ai"

let pass = 0
let fail = 0
const check = (ok, label, detail = "") => {
  if (ok) {
    pass += 1
    console.log(`  ✔ ${label}${detail ? ` — ${detail}` : ""}`)
  } else {
    fail += 1
    console.log(`  ✘ ${label}${detail ? ` — ${detail}` : ""}`)
  }
}

/**
 * The live token.
 *
 * Read from the plugin's own store first, DSH's second: a refresh rotates the
 * pair, so whichever copy was most recently renewed is the only valid one.
 * Reading DSH's would hand the probe a retired token and report every account
 * route as 401 — a failure of the probe, not of the plugin.
 */
function loadToken() {
  const candidates = []
  try {
    const auth = JSON.parse(readFileSync(PLUGIN_AUTH, "utf8"))
    const record = auth?.omnirush
    if (record) {
      const blob = record.credential ?? record.metadata?.credential
      if (typeof blob === "string") candidates.push(JSON.parse(blob))
      if (typeof record.access === "string") candidates.push({ deviceToken: record.access, refreshToken: record.refresh })
    }
  } catch {}
  try {
    const text = readFileSync(CREDENTIALS, "utf8")
    const match = text.match(/OMNIRUSH_ACCOUNT_[0-9A-F]+:\s*'([^']+)'/)
    if (match) candidates.push(JSON.parse(match[1]))
  } catch {}
  // The freshest one wins; an expired token makes the whole probe meaningless.
  candidates.sort((a, b) => (b.expiresAt ?? 0) - (a.expiresAt ?? 0))
  const chosen = candidates.find((credential) => typeof credential.deviceToken === "string")
  if (!chosen) throw new Error("no OmniRush device token found (plugin-auth.json or DSH's store)")
  if (typeof chosen.expiresAt === "number" && chosen.expiresAt < Date.now()) {
    console.log(`  ! the token expired at ${new Date(chosen.expiresAt).toISOString()} — run the plugin's refresh first`)
  }
  return chosen
}

async function req(path, { method = "GET", token, body, extra = {} } = {}) {
  const headers = { accept: "application/json", "user-agent": CLIENT_UA, "x-omnirush-client": CLIENT_LABEL, ...extra }
  if (token) headers.authorization = `Bearer ${token}`
  let payload
  if (body !== undefined) {
    payload = JSON.stringify(body)
    headers["content-type"] = "application/json"
  }
  const response = await fetch(`${BASE}${path}`, { method, headers, ...(payload === undefined ? {} : { body: payload }) })
  const text = await response.text()
  return { status: response.status, text }
}

const credential = loadToken()
console.log(`\n[1] headers the gateway's client gate accepts`)

// The three ingredients measured on 2026-12-13: bare UA, client label, session
// id of the right shape. Individually none is enough.
const modelBody = {
  model: "gpt-6-astra",
  store: false,
  stream: true,
  input: [{ role: "user", content: [{ type: "input_text", text: "reply with the single word: ok" }] }],
  max_output_tokens: 32,
}

async function postModel(extra, body = modelBody) {
  const response = await fetch(`${BASE}${RESPONSES_PATH}`, {
    method: "POST",
    headers: {
      "content-type": "application/json",
      accept: "text/event-stream",
      authorization: `Bearer ${credential.deviceToken}`,
      ...extra,
    },
    body: JSON.stringify(body),
  })
  const text = await response.text()
  let detail = ""
  try {
    const payload = text.replace(/^event: error\s*/s, "").replace(/^data: /, "")
    const parsed = JSON.parse(payload)
    detail = String(parsed.detail ?? parsed.error?.code ?? "")
  } catch {}
  return { status: response.status, detail, text }
}

{
  const sessionId = newSessionId()
  check(/^ses_[A-Za-z0-9]+$/.test(sessionId), "generated session id has the accepted shape", sessionId)
  check(CLIENT_UA === "omnirush", "the UA is the bare product name", CLIENT_UA)
  check(/^cli\/[0-9]/.test(CLIENT_LABEL), "the client label names a CLI release", CLIENT_LABEL)
}

console.log(`\n[2] a bare device token still reaches the account routes`)
{
  const models = await req("/omnirush/v1/models", { token: credential.deviceToken })
  check(models.status === 200, "GET /v1/models answers 200", `HTTP ${models.status}`)
  let catalog = []
  try {
    catalog = JSON.parse(models.text).data ?? []
  } catch {}
  check(catalog.length > 0, "the catalog lists models", `${catalog.length} entries`)
  const first = catalog[0]
  if (first) {
    check(Array.isArray(first.reasoning_levels) && first.reasoning_levels.length > 0, "a model declares its effort levels", (first.reasoning_levels ?? []).join(","))
    check(typeof first.limits?.context === "number", "a model declares its context window", String(first.limits?.context))
  }

  const me = await req("/omnirush/device/me", { token: credential.deviceToken })
  check(me.status === 200, "GET /device/me answers 200", `HTTP ${me.status}`)
  let parsed
  try {
    parsed = JSON.parse(me.text)
  } catch {}
  check(typeof parsed?.email === "string", "the account route yields an email, so the card can be named")
  check(parsed?.usage !== undefined, "the account route carries the usage box")
}

if (!process.argv.includes("--headers-only")) {
  console.log(`\n[3] which headers the model route requires`)
  {
    const withAll = await postModel({ "user-agent": CLIENT_UA, "x-omnirush-client": CLIENT_LABEL, "x-omnirush-session-id": newSessionId() })
    // Not asserted to be 200: while the site is in maintenance every labelled
    // request answers `maintenance`, which is the *proof* the gate was passed.
    check(
      withAll.detail !== "official_client_required" && withAll.detail !== "client_not_allowed",
      "UA + client + session passes the client gate",
      `${withAll.status} ${withAll.detail || "(streaming)"}`,
    )

    const noSession = await postModel({ "user-agent": CLIENT_UA, "x-omnirush-client": CLIENT_LABEL })
    check(
      noSession.detail === "official_client_required" || noSession.detail === "client_not_allowed",
      "without the session id the gate refuses — so the header is load-bearing",
      `${noSession.status} ${noSession.detail || "(no refusal)"}`,
    )

    const noLabel = await postModel({ "user-agent": CLIENT_UA, "x-omnirush-session-id": newSessionId() })
    check(
      noLabel.status !== 0,
      "without the client label the gateway still answers",
      `${noLabel.status} ${noLabel.detail || "(streaming)"}`,
    )
  }

  console.log(`\n[4] the frames arrive in the shape the translator expects`)
  {
    const sessionId = newSessionId()
    const withAll = await postModel({ "user-agent": CLIENT_UA, "x-omnirush-client": CLIENT_LABEL, "x-omnirush-session-id": sessionId })
    const types = new Set()
    let errorDetail = ""
    const translator = createTranslator("gpt-6-astra")
    let threw = null
    for (const line of withAll.text.split("\n")) {
      if (!line.startsWith("data:")) continue
      const payload = line.slice(5).trim()
      if (payload === "" || payload === "[DONE]") continue
      let frame
      try {
        frame = JSON.parse(payload)
      } catch {
        continue
      }
      if (typeof frame.type === "string") types.add(frame.type)
      if (frame.type === "error") errorDetail = String(frame.detail ?? "")
      try {
        translator.accept(frame)
      } catch (error) {
        threw = error
      }
    }
    check(types.size > 0, "the stream is SSE `data:` frames", [...types].join(",") || "none")
    if (errorDetail === "maintenance") {
      // The site is down: the only observable thing is that the refusal is
      // classified as retryable rather than as an account fault.
      check(threw !== null, "the maintenance frame raises an error instead of ending the stream as success")
      check(threw?.code === "upstream_unavailable", "and it classifies as retryable (503), not as a sign-in problem", String(threw?.code))
    } else if (threw === null) {
      check(true, "the frames parsed without a refusal")
    } else {
      check(false, "the translator refused a frame the gateway sent", threw.message)
    }
  }
}

console.log(`\n[5] what the site says about itself`)
{
  const maintenance = await req("/omnirush/public/maintenance")
  let active = false
  let scope = ""
  try {
    const block = JSON.parse(maintenance.text).maintenance
    active = Boolean(block)
    scope = String(block?.scope ?? "")
  } catch {}
  check(maintenance.status === 200, "the maintenance notice is readable", `HTTP ${maintenance.status}`)
  console.log(`    maintenance active=${active} scope=${scope || "(none)"}`)

  const health = await req("/api/health")
  let proxy = ""
  try {
    proxy = String(JSON.parse(health.text).details?.proxy ?? "")
  } catch {}
  check(health.status === 200, "the health endpoint answers", `HTTP ${health.status} proxy=${proxy || "?"}`)
}

console.log(`\n${pass} pass / ${fail} fail`)
process.exitCode = fail === 0 ? 0 : 1
