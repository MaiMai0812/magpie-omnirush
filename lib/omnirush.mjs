// OmniRush (omnirush.ai) as a magpie provider.
//
// OmniRush is not an OpenAI-compatible endpoint: its only model route is the
// OpenAI *Responses* API at POST {origin}/omnirush/v1/responses, and its
// catalog/account routes live under /omnirush/device on the site origin. So
// this module does three jobs and index.mjs only wires them to magpie's hooks:
//
//   · platform   — device-code sign-in, refresh, /device/me (account + usage),
//                  /v1/models (catalog)
//   · wire       — Responses-API request built from the chat body magpie sends,
//                  and the upstream SSE frames folded back into the OpenAI
//                  chat-completion SSE that @ai-sdk/openai-compatible reads
//   · quota      — /device/me's `usage` box turned into magpie's windows
//
// ── The client gate (measured 2026-12-13, see probe/) ──────────────────────
//
// The gateway refuses a model request with `official_client_required` unless
// the request names an official client *and* carries a chat session id:
//
//   | headers on POST /omnirush/v1/responses        | answer            |
//   |-----------------------------------------------|-------------------|
//   | none / only x-omnirush-client                 | 403 client_not_allowed |
//   | x-omnirush-client + x-omnirush-session-id     | passes the gate   |
//   | user-agent: omnirush (bare) + session id      | passes the gate   |
//   | x-omnirush-session-id: "" or "ses_" (empty)   | 403 client_not_allowed |
//   | x-omnirush-session-id: "ses_a-b" / "ses_$"    | 403 client_not_allowed |
//
// So the gate is a *shape* check on three things at once: the bare product
// User-Agent, `X-OmniRush-Client: cli/<version>`, and a session id matching
// ^ses_[A-Za-z0-9]+$. The official CLI produces exactly that (its engine sends
// `X-Session-Id: ses_<base62>`, which token-proxy.js:1102-1105 copies to
// X-OmniRush-Session-Id, and auth.js:82-98 supplies UA + client label).
//
// Having passed the gate, the gateway answers `maintenance` while the site is
// down (GET /omnirush/public/maintenance reports scope:"all", until:null as of
// 2026-12-13). That is an upstream state, retryable, and must not be reported
// as a sign-in problem — hence the dedicated error mapping in chat.mjs.

import { randomBytes } from "node:crypto"
import {
  CODES,
  OmniRushError,
  classifyInStream,
  errorResponse,
  openAiError,
  sse,
} from "./errors.mjs"

export const PROVIDER = "omnirush"
export const PROVIDER_NAME = "OmniRush"

/** The manager origin. Gateway and device routes both hang off it. */
export const BASE = "https://omnirush.ai"
export const GATEWAY_PATH = "/omnirush/v1"
export const RESPONSES_PATH = "/omnirush/v1/responses"
export const MODELS_PATH = "/omnirush/v1/models"
export const DEVICE_AUTHORIZE_PATH = "/omnirush/device/authorize"
export const DEVICE_TOKEN_PATH = "/omnirush/device/token"
export const DEVICE_REFRESH_PATH = "/omnirush/device/refresh"
export const DEVICE_ME_PATH = "/omnirush/device/me"
export const CAPABILITIES_PATH = "/omnirush/collect/capabilities"
export const MAINTENANCE_PATH = "/omnirush/public/maintenance"
export const CONSOLE_URL = "https://omnirush.ai/console"

/**
 * The client label the gateway's mandatory-update gate reads.
 *
 * Why a bare product name for the UA and a `cli/<version>` label: the official
 * proxy presents `user-agent: omnirush` explicitly *because* `omnirush/<x>` is
 * treated as a lookalike and refused (token-proxy.js:1090-1093). The version
 * only has to satisfy /^[0-9][0-9A-Za-z.+-]{0,31}$/ (auth.js:97).
 */
export const CLIENT_UA = "omnirush"
export const CLIENT_LABEL = "cli/3.0.9"

/** `X-OmniRush-Session-Id` must look like the engine's own: ^ses_[A-Za-z0-9]+$. */
const SESSION_ID = /^ses_[A-Za-z0-9]+$/

/** Every request to the manager names the client, as the official CLI does. */
export function clientHeaders() {
  return { "user-agent": CLIENT_UA, "x-omnirush-client": CLIENT_LABEL }
}

export function authHeaders(token) {
  return { accept: "application/json", authorization: `Bearer ${token}`, ...clientHeaders() }
}

/**
 * One chat session id per magpie conversation.
 *
 * Why the plugin makes these itself rather than reusing something magpie
 * hands the loader: the id is what the gateway keys a chat's model binding and
 * context-wrap reserve on, and it is checked by shape. Deriving it from the
 * request body would make it change mid-conversation (the body grows), which
 * the gateway reads as a different chat.
 */
export function newSessionId() {
  // base62-ish, 16 chars: well inside [A-Za-z0-9]+ and long enough to collide
  // never in practice.
  return `ses_${randomBytes(12).toString("base64url").replace(/[^A-Za-z0-9]/g, "").slice(0, 16)}`
}

export function isSessionId(value) {
  return typeof value === "string" && SESSION_ID.test(value)
}

/** The gateway base a credential names, else the shipped default. */
export function gatewayBase(credential) {
  const fromCredential = typeof credential?.gatewayUrl === "string" ? credential.gatewayUrl.trim() : ""
  if (fromCredential) return fromCredential.replace(/\/+$/, "")
  return `${BASE}${GATEWAY_PATH}`
}

export function responsesUrl(credential) {
  return `${gatewayBase(credential)}/responses`
}

// ── credentials ───────────────────────────────────────────────────────────────

/**
 * Read a credential out of whatever magpie stored.
 *
 * Accepts (in order): the JSON the plugin writes, DSH's `omnirush.json`
 * account blob, a bare device token (`omnirush-<hex>`), or a bare refresh
 * token (`omr_…`, which needs the refresh endpoint before it is usable).
 *
 * Why this is forgiving: magpie stores what `authorize()` returned, but a user
 * migrating from DSH pastes that file's `credential` object instead, and both
 * shapes must keep working across upgrades.
 */
export function parseCredential(value) {
  if (value === undefined || value === null) return undefined
  if (typeof value === "object") return normalizeCredential(value)
  const text = String(value).trim()
  if (!text) return undefined
  if (text.startsWith("{")) {
    try {
      const parsed = JSON.parse(text)
      if (parsed && typeof parsed === "object") return normalizeCredential(parsed)
    } catch {}
  }
  if (/^omnirush-[0-9a-f]{16,}$/i.test(text)) return { deviceToken: text }
  if (/^omr_[A-Za-z0-9_-]+$/.test(text)) return { refreshToken: text }
  // A JWT-shaped value is not something OmniRush issues; refuse rather than
  // send it and collect a confusing 401.
  return undefined
}

function normalizeCredential(record) {
  const source =
    record.credential && typeof record.credential === "object" ? record.credential : record
  const deviceToken =
    firstString(source.deviceToken, source.device_token, source.access_token, source.accessToken, source.access) ??
    (typeof record.access === "string" && record.access.startsWith("omnirush-") ? record.access : undefined)
  const refreshToken =
    firstString(source.refreshToken, source.refresh_token, source.refresh) ??
    (typeof record.refresh === "string" && record.refresh.startsWith("omr_") ? record.refresh : undefined)
  if (deviceToken === undefined && refreshToken === undefined) return undefined
  const out = {}
  if (deviceToken !== undefined) out.deviceToken = deviceToken
  if (refreshToken !== undefined) out.refreshToken = refreshToken
  const expiresAt = numberOf(source.expiresAt ?? source.expires_at)
  if (expiresAt !== undefined) out.expiresAt = expiresAt
  const deviceId = firstString(source.deviceId, source.device_id)
  if (deviceId !== undefined) out.deviceId = deviceId
  const gatewayUrl = firstString(source.gatewayUrl, source.gateway_url)
  if (gatewayUrl !== undefined) out.gatewayUrl = gatewayUrl
  const email = firstString(source.email) ?? firstString(record.email)
  if (email !== undefined) out.email = email
  const savedAt = numberOf(source.savedAt)
  if (savedAt !== undefined) out.savedAt = savedAt
  return out
}

function firstString(...values) {
  for (const value of values) {
    if (typeof value === "string" && value.trim() !== "") return value.trim()
  }
  return undefined
}

function numberOf(value) {
  return typeof value === "number" && Number.isFinite(value) ? value : undefined
}

export function hasDeviceToken(credential) {
  return typeof credential?.deviceToken === "string" && credential.deviceToken !== ""
}

/** Tokens last an hour; treat "expires within five minutes" as due. */
export function tokenFresh(credential, now = Date.now(), skewMs = 5 * 60_000) {
  if (!hasDeviceToken(credential)) return false
  if (credential.expiresAt === undefined) return true
  return credential.expiresAt - skewMs > now
}

export function serializeCredential(credential) {
  return JSON.stringify(credential)
}

// ── platform requests ─────────────────────────────────────────────────────────

const PLATFORM_TIMEOUT_MS = 30_000

async function platformJson(path, { method = "GET", token, body, fetchImpl = fetch, signal, timeoutMs = PLATFORM_TIMEOUT_MS } = {}) {
  const headers = token ? authHeaders(token) : { accept: "application/json", ...clientHeaders() }
  let payload
  if (body !== undefined) {
    payload = JSON.stringify(body)
    headers["content-type"] = "application/json"
  }
  let response
  try {
    response = await fetchImpl(`${BASE}${path}`, {
      method,
      headers,
      ...(payload === undefined ? {} : { body: payload }),
      signal: signal ?? AbortSignal.timeout(timeoutMs),
    })
  } catch (error) {
    throw new OmniRushError(
      `OmniRush：请求未发出（${error instanceof Error ? error.message : String(error)}）`,
      0,
      CODES.upstreamUnavailable,
    )
  }
  const text = await response.text()
  let json
  try {
    json = JSON.parse(text)
  } catch {
    json = undefined
  }
  return { status: response.status, text, json }
}

/** Device-code step one: ask the manager for a code and the page to approve it on. */
export async function startDeviceAuthorization({ deviceName = "magpie", fetchImpl = fetch, signal } = {}) {
  const reply = await platformJson(DEVICE_AUTHORIZE_PATH, {
    method: "POST",
    body: {
      client: "desktop",
      device_name: deviceName,
      platform: process.platform === "win32" ? "win32" : process.platform,
      os: process.platform === "win32" ? "windows" : process.platform,
    },
    fetchImpl,
    signal,
  })
  if (reply.status !== 200 || !reply.json || typeof reply.json !== "object") {
    throw new OmniRushError(
      `OmniRush：无法发起设备授权（HTTP ${reply.status}）：${reply.text.slice(0, 200)}`,
      reply.status,
      CODES.upstreamError,
    )
  }
  const deviceCode = firstString(reply.json.device_code)
  const userCode = firstString(reply.json.user_code)
  if (deviceCode === undefined || userCode === undefined) {
    throw new OmniRushError("OmniRush：设备授权响应缺少 device_code / user_code", 0, CODES.upstreamError)
  }
  const verificationUrl =
    firstString(reply.json.verification_uri_complete) ??
    `${CONSOLE_URL}?code=${encodeURIComponent(userCode)}`
  return {
    deviceCode,
    userCode,
    verificationUrl,
    expiresIn: numberOf(reply.json.expires_in) ?? 600,
    intervalMs: Math.max(1000, (numberOf(reply.json.interval) ?? 3) * 1000),
  }
}

/**
 * Device-code step two: poll until the user approves on the console.
 *
 * `428 authorization_pending` is the normal in-between answer — the user has
 * not clicked yet — and must keep polling; only `expired_token` / a bare 4xx
 * ends the wait (auth.js:14-19 documents the same contract).
 */
export async function pollDeviceToken(deviceCode, { intervalMs = 3000, timeoutMs = 10 * 60_000, fetchImpl = fetch, signal } = {}) {
  const deadline = Date.now() + timeoutMs
  let lastReason = ""
  for (;;) {
    if (Date.now() > deadline) {
      throw new OmniRushError(
        `OmniRush：设备授权超时${lastReason === "" ? "" : `（${lastReason}）`}`,
        0,
        CODES.signInRequired,
      )
    }
    if (signal?.aborted === true) throw new OmniRushError("OmniRush：设备授权已取消", 0, CODES.signInRequired)
    const reply = await platformJson(DEVICE_TOKEN_PATH, {
      method: "POST",
      body: { device_code: deviceCode },
      fetchImpl,
      signal,
      timeoutMs: 20_000,
    })
    if (reply.status === 200) return credentialFromTokenReply(reply.json)
    const detail = reply.json && typeof reply.json.detail === "string" ? reply.json.detail : ""
    lastReason = detail !== "" ? detail : `HTTP ${reply.status}`
    if (reply.status === 428 || detail === "authorization_pending") {
      await sleep(intervalMs, signal)
      continue
    }
    if (detail === "slow_down") {
      await sleep(intervalMs + 2000, signal)
      continue
    }
    throw new OmniRushError(`OmniRush：设备授权失败（HTTP ${reply.status}）：${lastReason}`, reply.status, CODES.signInRequired)
  }
}

function sleep(ms, signal) {
  return new Promise((resolve) => {
    if (signal?.aborted === true) {
      resolve()
      return
    }
    const timer = setTimeout(() => {
      signal?.removeEventListener("abort", onAbort)
      resolve()
    }, ms)
    const onAbort = () => {
      clearTimeout(timer)
      resolve()
    }
    signal?.addEventListener("abort", onAbort, { once: true })
  })
}

/** Turn a /device/token or /device/refresh answer into a storable credential. */
export function credentialFromTokenReply(json) {
  const record = json && typeof json === "object" ? json : {}
  const accessToken = firstString(record.access_token)
  if (accessToken === undefined) {
    throw new OmniRushError("OmniRush：令牌响应缺少 access_token", 0, CODES.upstreamError)
  }
  const expiresIn = numberOf(record.expires_in) ?? 3599
  const credential = { deviceToken: accessToken, expiresAt: Date.now() + expiresIn * 1000 }
  const refreshToken = firstString(record.refresh_token)
  if (refreshToken !== undefined) credential.refreshToken = refreshToken
  const deviceId = firstString(record.device_id)
  if (deviceId !== undefined) credential.deviceId = deviceId
  const gatewayUrl = firstString(record.gateway_url)
  if (gatewayUrl !== undefined) credential.gatewayUrl = gatewayUrl
  credential.savedAt = Date.now()
  return credential
}

/**
 * Exchange the refresh token for a fresh pair.
 *
 * ⚠ /device/refresh, not /device/token: the code-exchange endpoint rejects a
 * refresh token for want of a device_code (422). Rotation semantics are in
 * auth.js:20-43 — the replaced token keeps working for a grace window, so a
 * failed write here is recoverable but must not be retried with the old value
 * after a *successful* rotation.
 */
export async function refreshCredential(credential, { fetchImpl = fetch, signal } = {}) {
  const refreshToken = firstString(credential?.refreshToken)
  if (refreshToken === undefined) {
    throw new OmniRushError("OmniRush：登录已过期，且没有可续期的 refresh_token", 401, CODES.sessionExpired)
  }
  const reply = await platformJson(DEVICE_REFRESH_PATH, {
    method: "POST",
    body: { refresh_token: refreshToken },
    fetchImpl,
    signal,
    timeoutMs: 20_000,
  })
  if (reply.status !== 200 || !reply.json) {
    const detail = reply.json && typeof reply.json.detail === "string" ? reply.json.detail : reply.text.slice(0, 200)
    const expired = reply.status === 401 || detail === "refresh_token_invalid_or_expired"
    throw new OmniRushError(`OmniRush：续期失败（HTTP ${reply.status}）：${detail}`, reply.status, expired ? CODES.sessionExpired : CODES.upstreamError)
  }
  const renewed = credentialFromTokenReply(reply.json)
  return {
    ...credential,
    ...renewed,
    // The answer sometimes omits these; the old values still apply.
    ...(renewed.refreshToken === undefined ? { refreshToken } : {}),
    ...(renewed.deviceId === undefined && credential.deviceId !== undefined ? { deviceId: credential.deviceId } : {}),
    ...(renewed.gatewayUrl === undefined && credential.gatewayUrl !== undefined ? { gatewayUrl: credential.gatewayUrl } : {}),
    ...(credential.email === undefined ? {} : { email: credential.email }),
  }
}

/**
 * GET /device/me — the account box: identity, `usage`, `client_update`,
 * `model_access`. Also the sign-in probe, since it is one request that answers
 * both "is the token alive" and "what does the account have left".
 */
export async function fetchMe(credential, { fetchImpl = fetch, signal } = {}) {
  if (!hasDeviceToken(credential)) {
    throw new OmniRushError("OmniRush：没有设备令牌", 401, CODES.signInRequired)
  }
  const reply = await platformJson(DEVICE_ME_PATH, { token: credential.deviceToken, fetchImpl, signal })
  if (reply.status === 401 || reply.status === 403) {
    throw new OmniRushError(`OmniRush：登录态已失效（HTTP ${reply.status}）`, reply.status, CODES.sessionExpired)
  }
  if (reply.status !== 200 || !reply.json || typeof reply.json !== "object") {
    throw new OmniRushError(
      `OmniRush：账号接口返回 HTTP ${reply.status}${reply.text ? `：${reply.text.slice(0, 160)}` : ""}`,
      reply.status,
      reply.status >= 500 ? CODES.upstreamUnavailable : CODES.upstreamError,
    )
  }
  return reply.json
}

/** GET /v1/models — the catalog the console lists. */
export async function fetchModelCatalog(credential, { fetchImpl = fetch, signal } = {}) {
  if (!hasDeviceToken(credential)) return []
  const reply = await platformJson(MODELS_PATH, { token: credential.deviceToken, fetchImpl, signal: signal ?? AbortSignal.timeout(15_000) })
  if (reply.status !== 200 || !reply.json) return []
  return decodeModels(reply.json)
}

/**
 * Decode the catalog.
 *
 * `status` filters retired entries. `reasoning_levels` is the account-visible
 * effort list — it drives the effort picker, so a model without it must not
 * pretend to take one. `limits` may be absent; 0 means "magpie, look it up"
 * rather than a guessed window (HOOKS 十一之三).
 */
export function decodeModels(body) {
  const record = body && typeof body === "object" ? body : {}
  const raw = Array.isArray(record.data) ? record.data : Array.isArray(record.models) ? record.models : []
  const out = []
  const seen = new Set()
  for (const item of raw) {
    if (!item || typeof item !== "object") continue
    const id = firstString(item.id)
    if (id === undefined || seen.has(id)) continue
    const status = firstString(item.status) ?? "active"
    if (status !== "active") continue
    seen.add(id)
    const limits = item.limits && typeof item.limits === "object" ? item.limits : {}
    const capabilities = item.capabilities && typeof item.capabilities === "object" ? item.capabilities : {}
    const levels = Array.isArray(item.reasoning_levels)
      ? item.reasoning_levels.filter((level) => typeof level === "string" && level.trim() !== "")
      : []
    const name = firstString(item.display_name) ?? id
    const model = {
      id,
      name,
      context: numberOf(limits.context) ?? 0,
      output: numberOf(limits.output) ?? 0,
      image: capabilities.image_input !== false,
      tools: capabilities.tool_call !== false,
      reasoning: capabilities.reasoning === true || levels.length > 0,
      levels,
    }
    const family = firstString(item.family)
    if (family !== undefined) model.family = family
    out.push(model)
  }
  return out
}

/** Ask whether the site is up. Best effort: null when even that failed. */
export async function fetchMaintenance({ fetchImpl = fetch, signal } = {}) {
  try {
    const reply = await platformJson(MAINTENANCE_PATH, { fetchImpl, signal: signal ?? AbortSignal.timeout(10_000) })
    if (reply.status !== 200 || !reply.json) return null
    const block = reply.json.maintenance
    if (!block || typeof block !== "object") return { active: false }
    return {
      active: true,
      scope: firstString(block.scope) ?? "all",
      until: firstString(block.until) ?? null,
      message: firstString(block.message) ?? "",
    }
  } catch {
    return null
  }
}

/**
 * The strict-session switch from /collect/capabilities.
 *
 * Read so the plugin knows whether the gateway expects a POST to bind a chat
 * before its first model request. `bind:false` today (measured 2026-12-13), but
 * the field is the server's own contract and it is cheap to honour.
 */
export async function fetchStrictSessions(credential, { fetchImpl = fetch, signal } = {}) {
  try {
    const reply = await platformJson(CAPABILITIES_PATH, { fetchImpl, signal: signal ?? AbortSignal.timeout(10_000) })
    if (reply.status !== 200 || !reply.json) return null
    const block = reply.json.strict_sessions
    if (!block || typeof block !== "object" || block.bind !== true) return null
    return {
      mode: firstString(block.mode) ?? "enforce",
      path: firstString(block.path) ?? "/omnirush/device/session-binding",
      header: (firstString(block.header) ?? "X-OmniRush-Strict-Session").toLowerCase(),
    }
  } catch {
    return null
  }
}

/**
 * Bind a chat to a model before its first model request.
 *
 * Returns "bound" / "not-bound" (the server will not bind it — keep going
 * unbound) / "held" (a refusal the caller should surface). The body shape is
 * from strict-sessions.mjs:134-141 and the refusal details from :159-176.
 */
export async function bindSession(credential, { sessionId, model, mode = "native", path, fetchImpl = fetch, signal } = {}) {
  if (!isSessionId(sessionId)) return { state: "not-bound" }
  const route = firstString(path) ?? "/omnirush/device/session-binding"
  const reply = await platformJson(route, {
    method: "POST",
    token: credential.deviceToken,
    body: { session_id: sessionId, model, mode },
    fetchImpl,
    signal: signal ?? AbortSignal.timeout(5000),
  })
  if (reply.status === 200) return { state: "bound" }
  const detail = reply.json && typeof reply.json.detail === "string" ? reply.json.detail : ""
  if (detail === "verification_required") {
    return {
      state: "held",
      message: "OmniRush: this account needs verification before it can use models — https://omnirush.ai/console",
    }
  }
  if (detail === "session_binding_conflict" || detail === "session_model_used") {
    return { state: "held", message: `OmniRush: this chat is bound to another model (${detail}). Start a new chat.` }
  }
  // 400/422: a chat the server will not bind (a Claude chat, a refused model).
  return { state: "not-bound" }
}

// ── the wire: chat body → Responses request ───────────────────────────────────

const IMAGE_PLACEHOLDER = "[图片：OmniRush 通道暂不支持图片输入]"

/**
 * Build the Responses-API body from the OpenAI chat body magpie's SDK sends.
 *
 * Three shape rules, all measured against the real gateway:
 *   1. `input` items are {role, content:[{type:"input_text"|"output_text"}]};
 *      a bare string is accepted by some routes but `text` items are not.
 *   2. tool calls are top-level `function_call` items and their results are
 *      `function_call_output` items — the Responses API has no `tool` role,
 *      and an orphaned call or result makes the upstream refuse the request.
 *   3. tools are flat {type:"function", name, description, parameters}; the
 *      chat-completions nested shape is silently dropped.
 */
export function buildResponsesBody(chat, { sessionId } = {}) {
  const messages = Array.isArray(chat?.messages) ? chat.messages : []
  const { keepCalls, keepResults } = pairTools(messages)
  const input = []
  const systemParts = []

  for (const message of messages) {
    if (!message || typeof message !== "object") continue
    const role = message.role
    if (role === "system" || role === "developer") {
      const text = contentText(message.content)
      if (text) systemParts.push(text)
      continue
    }
    if (role === "tool") {
      const callId = toolCallIdOf(message)
      if (callId === undefined || !keepResults.has(callId)) continue
      input.push({ type: "function_call_output", call_id: callId, output: contentText(message.content) })
      continue
    }
    if (role !== "user" && role !== "assistant") continue

    const blocks = Array.isArray(message.content)
      ? message.content
      : typeof message.content === "string"
        ? [{ type: "text", text: message.content }]
        : []
    const texts = []
    const calls = []
    for (const block of blocks) {
      if (!block || typeof block !== "object") continue
      if (block.type === "tool-call" || block.type === "tool_use") {
        const id = firstString(block.id, block.toolCallId)
        const name = firstString(block.name, block.toolName)
        if (id === undefined || name === undefined || !keepCalls.has(id)) continue
        calls.push({ type: "function_call", call_id: id, name, arguments: JSON.stringify(parseArguments(block.arguments ?? block.input)) })
        continue
      }
      if (block.type === "tool-result" || block.type === "tool_result") {
        const id = firstString(block.toolCallId, block.tool_use_id, block.id)
        if (id === undefined || !keepResults.has(id)) continue
        input.push({ type: "function_call_output", call_id: id, output: contentText(block.content ?? block.result) })
        continue
      }
      if (block.type === "image") {
        texts.push(IMAGE_PLACEHOLDER)
        continue
      }
      if (block.type === "text" && typeof block.text === "string" && block.text !== "") texts.push(block.text)
    }
    // tool_calls on the OpenAI message shape (SDK also emits this form).
    for (const call of Array.isArray(message.tool_calls) ? message.tool_calls : []) {
      const id = firstString(call?.id)
      const name = firstString(call?.function?.name, call?.name)
      if (id === undefined || name === undefined || !keepCalls.has(id)) continue
      calls.push({ type: "function_call", call_id: id, name, arguments: JSON.stringify(parseArguments(call?.function?.arguments ?? call?.arguments)) })
    }
    if (texts.length > 0) {
      input.push({ role: role === "assistant" ? "assistant" : "user", content: [{ type: role === "assistant" ? "output_text" : "input_text", text: texts.join("\n") }] })
    }
    for (const call of calls) input.push(call)
  }

  const body = {
    model: String(chat?.model ?? ""),
    // Streaming is the only mode the adapter asks for. `store:false` because
    // the gateway persists a stored response server-side and bills/captures it.
    store: false,
    stream: true,
    input: input.length > 0 ? input : [{ role: "user", content: [{ type: "input_text", text: " " }] }],
  }

  const systemText = systemParts.filter(Boolean).join("\n\n")
  if (systemText) body.instructions = systemText

  const tools = Array.isArray(chat?.tools) ? chat.tools : []
  if (tools.length > 0) {
    body.tools = tools.map((tool) => flatTool(tool)).filter((tool) => tool !== undefined)
    if (body.tools.length === 0) delete body.tools
  }

  const maxTokens = numberOf(chat?.max_tokens) ?? numberOf(chat?.max_completion_tokens)
  if (maxTokens !== undefined && maxTokens > 0) body.max_output_tokens = maxTokens
  const temperature = numberOf(chat?.temperature)
  if (temperature !== undefined) body.temperature = temperature
  const topP = numberOf(chat?.top_p)
  if (topP !== undefined) body.top_p = topP
  if (Array.isArray(chat?.stop) && chat.stop.length > 0) body.stop = chat.stop
  else if (typeof chat?.stop === "string" && chat.stop !== "") body.stop = [chat.stop]

  const effort = effortOf(chat)
  if (effort !== undefined) body.reasoning = { effort }

  if (sessionId !== undefined && isSessionId(sessionId)) body.session_id = sessionId
  return body
}

function flatTool(tool) {
  if (!tool || typeof tool !== "object") return undefined
  const fn = tool.function && typeof tool.function === "object" ? tool.function : tool
  const name = firstString(fn.name)
  if (name === undefined) return undefined
  const out = { type: "function", name }
  const description = firstString(fn.description)
  if (description !== undefined) out.description = description
  // Hand the schema over untouched: DSH-style tools use additionalProperties as
  // a map (env vars, etc.), so adding additionalProperties:false deletes them.
  const parameters = fn.parameters && typeof fn.parameters === "object" ? fn.parameters : { type: "object", properties: {} }
  out.parameters = parameters
  return out
}

/** Read the effort magpie (or the agent) asked for, from wherever it landed. */
export function effortOf(chat) {
  const direct = firstString(chat?.reasoning_effort, chat?.reasoningEffort, chat?.reasoning?.effort)
  if (direct !== undefined) return mapEffort(direct)
  const options = chat?.providerOptions && typeof chat.providerOptions === "object" ? chat.providerOptions : undefined
  const nested = options?.openai && typeof options.openai === "object" ? options.openai : undefined
  const fromOptions = firstString(nested?.reasoningEffort, nested?.reasoning_effort)
  if (fromOptions !== undefined) return mapEffort(fromOptions)
  return undefined
}

/** The catalog's level names are the wire's, but accept the common synonyms. */
export function mapEffort(effort) {
  switch (String(effort).trim().toLowerCase()) {
    case "none":
    case "off":
    case "minimal":
    case "low":
      return "low"
    case "medium":
    case "mid":
      return "medium"
    case "high":
      return "high"
    case "xhigh":
    case "x-high":
      return "xhigh"
    case "max":
    case "ultra":
      return "max"
    default:
      return undefined
  }
}

function parseArguments(raw) {
  if (raw && typeof raw === "object") return raw
  if (typeof raw !== "string" || raw.trim() === "") return {}
  try {
    const parsed = JSON.parse(raw)
    return parsed && typeof parsed === "object" && !Array.isArray(parsed) ? parsed : {}
  } catch {
    return {}
  }
}

function contentText(content) {
  if (typeof content === "string") return content
  if (!Array.isArray(content)) return ""
  const parts = []
  for (const block of content) {
    if (typeof block === "string") {
      parts.push(block)
      continue
    }
    if (!block || typeof block !== "object") continue
    if (block.type === "text" && typeof block.text === "string") parts.push(block.text)
    else if (block.type === "image") parts.push(IMAGE_PLACEHOLDER)
  }
  return parts.join("\n")
}

function toolCallIdOf(message) {
  return firstString(message.toolCallId, message.tool_call_id, message.source?.callId)
}

/**
 * Which tool calls have exactly one result.
 *
 * Why by single id rather than per assistant message: an assistant turn that
 * holds two calls where only one came back still has one usable pair, and
 * dropping both would lose a completed tool round. An orphan on either side is
 * what the gateway refuses, so only paired ids survive.
 */
export function pairTools(messages) {
  const calls = new Map()
  const results = new Map()
  for (const message of Array.isArray(messages) ? messages : []) {
    if (!message || typeof message !== "object") continue
    if (message.role === "assistant") {
      for (const call of Array.isArray(message.tool_calls) ? message.tool_calls : []) {
        const id = firstString(call?.id)
        const name = firstString(call?.function?.name, call?.name)
        if (id !== undefined && name !== undefined) calls.set(id, name)
      }
      for (const block of Array.isArray(message.content) ? message.content : []) {
        if (!block || typeof block !== "object") continue
        if (block.type !== "tool-call" && block.type !== "tool_use") continue
        const id = firstString(block.id, block.toolCallId)
        const name = firstString(block.name, block.toolName)
        if (id !== undefined && name !== undefined) calls.set(id, name)
      }
    }
    if (message.role === "tool") {
      const id = toolCallIdOf(message)
      if (id !== undefined) results.set(id, (results.get(id) ?? 0) + 1)
    }
    for (const block of Array.isArray(message.content) ? message.content : []) {
      if (!block || typeof block !== "object") continue
      if (block.type !== "tool-result" && block.type !== "tool_result") continue
      const id = firstString(block.toolCallId, block.tool_use_id, block.id)
      if (id !== undefined) results.set(id, (results.get(id) ?? 0) + 1)
    }
  }
  const keepCalls = new Set()
  const keepResults = new Set()
  for (const id of calls.keys()) {
    if ((results.get(id) ?? 0) > 0) {
      keepCalls.add(id)
      keepResults.add(id)
    }
  }
  return { keepCalls, keepResults }
}

// ── the wire: Responses SSE → chat-completion SSE ─────────────────────────────

/**
 * Fold the Responses stream into chat-completion chunks.
 *
 * Upstream frames handled (they are the Responses API's own, as the official
 * engine reads them):
 *   response.output_text.delta              → delta.content
 *   response.reasoning_summary_text.delta   → delta.reasoning_content
 *   response.reasoning_text.delta           → delta.reasoning_content
 *   response.output_item.added (function_call) → tool_calls[0] with id+name
 *   response.function_call_arguments.delta  → tool_calls[0].function.arguments
 *   response.completed / .incomplete        → finish_reason + usage
 *   error / response.failed                 → an error chunk
 *
 * Two things this must not do:
 *   · put an id on only the first tool-call chunk — @ai-sdk's accumulator
 *     rejects a `tool-call-delta` without a string id, so every fragment of a
 *     call carries the same id;
 *   · drop the trailing usage frame — magpie shows tokens only from it.
 */
export function createTranslator(model) {
  const tools = new Map() // output_index → { index, id, name, closed }
  let nextToolIndex = 0
  let finish = ""
  let usage
  let finished = false

  const chunk = (delta, extra = {}) => ({
    id: "chatcmpl-omnirush",
    object: "chat.completion.chunk",
    created: Math.floor(Date.now() / 1000),
    model,
    choices: [{ index: 0, delta, finish_reason: null, logprobs: null }],
    ...extra,
  })

  const finalChunk = (reason) => ({
    id: "chatcmpl-omnirush",
    object: "chat.completion.chunk",
    created: Math.floor(Date.now() / 1000),
    model,
    choices: [{ index: 0, delta: {}, finish_reason: reason, logprobs: null }],
    ...(usage === undefined ? {} : { usage }),
  })

  function usageOf(raw) {
    if (!raw || typeof raw !== "object") return undefined
    const input = numberOf(raw.input_tokens) ?? 0
    const output = numberOf(raw.output_tokens) ?? 0
    const reasoning = numberOf(raw.output_tokens_details?.reasoning_tokens)
    const cached = numberOf(raw.input_tokens_details?.cached_tokens)
    return {
      prompt_tokens: input,
      completion_tokens: output,
      total_tokens: input + output,
      ...(reasoning === undefined ? {} : { completion_tokens_details: { reasoning_tokens: reasoning } }),
      ...(cached === undefined ? {} : { prompt_tokens_details: { cached_tokens: cached } }),
    }
  }

  function mapFinish(reason) {
    switch (reason) {
      case "max_output_tokens":
      case "max_tokens":
        return "length"
      case "content_filter":
        return "content_filter"
      default:
        return ""
    }
  }

  /** Feed one parsed SSE frame; returns the chunk strings to send (may be []). */
  function accept(frame) {
    if (!frame || typeof frame !== "object") return []
    const type = typeof frame.type === "string" ? frame.type : ""

    if (type === "error") {
      const detail = String(frame.detail ?? frame.error?.code ?? "")
      const message = String(frame.error?.message ?? frame.message ?? detail)
      // Classified here, not left as a bare upstream_error: `maintenance` and
      // `official_client_required` arrive as an SSE event *after* the HTTP
      // status is already 200, so this is the only place their status can be
      // decided. Without this, maintenance reads as a generic failure and
      // magpie throws the account away instead of retrying.
      const status = typeof frame.error?.status === "number" ? frame.error.status : 0
      throw classifyInStream(status, detail, message)
    }
    if (type === "response.failed") {
      const error = frame.response?.error
      const detail = String(error?.code ?? "response_failed")
      const message = String(error?.message ?? "OmniRush: the response failed")
      throw classifyInStream(typeof error?.status === "number" ? error.status : 0, detail, message)
    }
    if (type === "response.output_item.added" && frame.item?.type === "function_call") {
      const outputIndex = numberOf(frame.output_index) ?? tools.size
      const callId = firstString(frame.item.call_id, frame.item.id) ?? `call_${outputIndex}`
      const index = nextToolIndex++
      tools.set(outputIndex, { index, id: callId, name: firstString(frame.item.name) ?? "", closed: false })
      return [chunk({
        tool_calls: [{ index, id: callId, type: "function", function: { name: firstString(frame.item.name) ?? "", arguments: "" } }],
      })]
    }
    if (type === "response.function_call_arguments.delta") {
      const outputIndex = numberOf(frame.output_index) ?? 0
      const tool = tools.get(outputIndex)
      const delta = typeof frame.delta === "string" ? frame.delta : ""
      if (tool === undefined || delta === "") return []
      // Every fragment carries the id and index: the accumulator keys the
      // call off them, and a missing id is a hard error mid-stream.
      return [chunk({ tool_calls: [{ index: tool.index, id: tool.id, type: "function", function: { arguments: delta } }] })]
    }
    if (type === "response.output_text.delta") {
      const delta = typeof frame.delta === "string" ? frame.delta : ""
      return delta === "" ? [] : [chunk({ content: delta })]
    }
    if (type === "response.reasoning_summary_text.delta" || type === "response.reasoning_text.delta" || type === "response.reasoning.delta") {
      const delta = typeof frame.delta === "string" ? frame.delta : ""
      return delta === "" ? [] : [chunk({ reasoning_content: delta })]
    }
    if (type === "response.completed" || type === "response.incomplete") {
      finished = true
      usage = usageOf(frame.response?.usage)
      const incomplete = firstString(frame.response?.incomplete_details?.reason)
      const status = firstString(frame.response?.status)
      const mapped = mapFinish(incomplete ?? status ?? "")
      finish = mapped !== "" ? mapped : tools.size > 0 ? "tool_calls" : "stop"
      return []
    }
    return []
  }

  /** The frames that end a stream: the finish chunk, an optional usage-only chunk, [DONE]. */
  function close() {
    if (!finished) finish = tools.size > 0 ? "tool_calls" : "stop"
    const out = [finalChunk(finish || "stop")]
    // A usage-only frame (choices: []) is what the AI SDK reads tokens from
    // when the finish chunk's usage is already consumed; harmless when empty.
    if (usage !== undefined) out.push({ id: "chatcmpl-omnirush", object: "chat.completion.chunk", created: Math.floor(Date.now() / 1000), model, choices: [], usage })
    out.push("[DONE]")
    return out
  }

  return { accept, close }
}

// ── quota: /device/me's usage box → magpie windows ────────────────────────────

/**
 * Turn `usage` from /device/me into magpie's card.
 *
 * The box (measured 2026-12-13):
 *   day:  {allowance, used, reserved, resets_at}   the per-day token grant
 *   week: {limit, used, resets_at}                 the weekly cap
 *   pot:  {balance, credited}                      the bonus pot
 *   token_limit / used_tokens / remaining_tokens / resets_at
 *
 * Every window carries a real `used`, never `aside`-only: a card whose windows
 * all sit out routing is invisible to magpie's router (HOOKS 三 ①).
 */
export function usageCard(me, { plan = "OmniRush" } = {}) {
  const usage = me && typeof me === "object" && me.usage && typeof me.usage === "object" ? me.usage : {}
  const windows = []
  const day = usage.day && typeof usage.day === "object" ? usage.day : undefined
  const week = usage.week && typeof usage.week === "object" ? usage.week : undefined
  const pot = usage.pot && typeof usage.pot === "object" ? usage.pot : undefined

  const dayLimit = numberOf(day?.allowance)
  const dayUsed = numberOf(day?.used)
  if (dayLimit !== undefined && dayLimit > 0) {
    windows.push(percentWindow("今日 token", dayUsed ?? 0, dayLimit, day?.resets_at, 86_400, "tokens"))
  }
  const weekLimit = numberOf(week?.limit)
  const weekUsed = numberOf(week?.used)
  if (weekLimit !== undefined && weekLimit > 0) {
    windows.push(percentWindow("本周 token", weekUsed ?? 0, weekLimit, week?.resets_at, 7 * 86_400, "tokens"))
  }
  if (windows.length === 0) {
    // A box without day/week (an older account shape): fall back to the
    // aggregate fields rather than show nothing.
    const limit = numberOf(usage.token_limit)
    const used = numberOf(usage.used_tokens)
    if (limit !== undefined && limit > 0) windows.push(percentWindow("今日 token", used ?? 0, limit, usage.resets_at, 86_400, "tokens"))
  }

  const potBalance = numberOf(pot?.balance)
  if (potBalance !== undefined) {
    // The pot has no ceiling — showing "balance / balance" would always read
    // 100%. `textOnly` says exactly that, and it reaches magpie as a flag.
    windows.push({ name: "奖励池", textOnly: true, display: `${formatNumber(potBalance)} tokens`, unit: "tokens" })
  }

  const card = { plan, windows }
  const remaining = numberOf(usage.remaining_tokens)
  if (remaining !== undefined) card.balance = `${formatNumber(remaining)} tokens`
  const email = firstString(me?.email)
  if (email !== undefined) card.user = email
  if (windows.length === 0) card.error = "OmniRush 的用量接口没有给出任何可展示的额度"
  return card
}

function percentWindow(name, used, limit, resetsAt, span, unit) {
  const share = limit > 0 ? (used / limit) * 100 : 0
  const window = {
    name,
    used: Math.round(share * 100) / 100,
    amount: used,
    limit,
    unit,
    span,
    display: `${formatNumber(used)} / ${formatNumber(limit)} ${unit}`,
  }
  const iso = isoOf(resetsAt)
  if (iso !== undefined) window.resetsAt = iso
  return window
}

function formatNumber(value) {
  return value.toLocaleString("en-US", { maximumFractionDigits: 0 })
}

/** magpie only accepts ISO / epoch for a time; a bare vendor string is dropped whole. */
function isoOf(value) {
  if (value === undefined || value === null) return undefined
  if (typeof value === "number" && Number.isFinite(value)) {
    const ms = value < 1e12 ? value * 1000 : value
    const date = new Date(ms)
    return Number.isNaN(date.getTime()) ? undefined : date.toISOString()
  }
  const text = String(value).trim()
  if (text === "") return undefined
  const parsed = Date.parse(text)
  if (!Number.isNaN(parsed)) return new Date(parsed).toISOString()
  return undefined
}

// ── re-exports so index.mjs has one import ────────────────────────────────────

export { CODES, OmniRushError, errorResponse, openAiError, sse }
export { classify } from "./errors.mjs"
