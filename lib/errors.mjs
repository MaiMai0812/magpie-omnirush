// Error plumbing, shared by every module here.
//
// One error has to answer three questions at once (ERROR-CODES.md §1):
//   HTTP status — what magpie does (retry? switch account? bench the model?)
//   code        — what a program branches on, from a closed vocabulary
//   message     — what a human reads, with the upstream's own words kept
//
// The status is the only channel magpie actually acts on, so the mapping
// below is the important part: 4xx means "this request is wrong, retrying is
// pointless", 5xx means "the far side is unwell, retrying may work".

export const CODES = Object.freeze({
  signInRequired: "sign_in_required",
  sessionExpired: "session_expired",
  auditBlocked: "audit_blocked",
  invalidRequest: "invalid_request",
  modelNotFound: "model_not_found",
  concurrencyConflict: "concurrency_conflict",
  rateLimited: "rate_limited",
  upstreamUnavailable: "upstream_unavailable",
  upstreamTimeout: "upstream_timeout",
  upstreamError: "upstream_error",
  internalError: "internal_error",
  notImplemented: "not_implemented",
  /** Site-wide maintenance: retryable, and emphatically not a sign-in problem. */
  maintenance: "upstream_unavailable",
})

const VOCABULARY = new Set(Object.values(CODES))

/**
 * An error that carries the three fields above.
 *
 * `detail` holds OmniRush's own `detail` string (e.g. `maintenance`,
 * `official_client_required`) so call sites can branch without re-parsing the
 * message text.
 */
export class OmniRushError extends Error {
  constructor(message, status = 0, code = CODES.upstreamError, extra = {}) {
    super(String(message))
    this.name = "OmniRushError"
    if (status) this.status = status
    this.code = VOCABULARY.has(code) ? code : CODES.upstreamError
    if (extra.detail !== undefined) this.detail = extra.detail
    if (extra.cause !== undefined) this.cause = extra.cause
    if (extra.retryAfterMs !== undefined) this.retryAfterMs = extra.retryAfterMs
  }
}

/**
 * The status magpie acts on.
 *
 * Why this is not just `error.status`: a transport failure has no status, and
 * passing 0 through would let magpie treat it as an unknown 5xx-less error.
 * And a 403 from this gateway is never "your key is wrong" once we are past
 * the client gate — it is either the gate or a policy refusal, both of which
 * a different account does not fix.
 */
export function chatErrorStatus(error) {
  const status = Number(error?.status) || 0
  if (error?.code === CODES.sessionExpired) return 401
  if (error?.code === CODES.signInRequired) return 401
  if (error?.detail === "official_client_required" || error?.detail === "client_not_allowed") {
    // The gate is about the client we claim to be, not about the account:
    // 502 keeps magpie retrying instead of benching a perfectly good token.
    return 502
  }
  if (error?.detail === "maintenance") return 503
  if (status === 401) return 401
  if (status === 403) return 403
  if (status === 404) return 404
  if (status === 409) return 409
  if (status === 429) return 429
  if (status === 400 || status === 422) return 400
  if (status >= 500) return status
  if (status >= 400) return status
  return 502
}

/** The code a caught error should be reported under. */
export function errorCode(error) {
  if (error?.code && VOCABULARY.has(error.code)) return error.code
  const status = Number(error?.status) || 0
  if (status === 401 || status === 403) return CODES.sessionExpired
  if (status === 404) return CODES.modelNotFound
  if (status === 409) return CODES.concurrencyConflict
  if (status === 429) return CODES.rateLimited
  if (status === 501) return CODES.notImplemented
  if (status === 503 || status === 504) return CODES.upstreamUnavailable
  return CODES.upstreamError
}

const encoder = new TextEncoder()

/** One `data: {...}` frame, exactly as an OpenAI-compatible stream writes it. */
export function sse(payload) {
  return typeof payload === "string" ? `data: ${payload}\n\n` : `data: ${JSON.stringify(payload)}\n\n`
}

export function jsonResponse(value, status = 200) {
  return new Response(JSON.stringify(value), {
    status,
    headers: { "content-type": "application/json; charset=utf-8" },
  })
}

/**
 * An OpenAI-shaped error body.
 *
 * `X-Magpie-Sign-In: kept` marks a failure that is *not* a dead sign-in, so
 * magpie keeps the account instead of benching it and asking the user to sign
 * in for something signing in cannot fix (HOOKS 七 / ERROR-CODES R5). It is set
 * on the two shapes that would otherwise read as an account problem:
 *   · a 401/403 whose cause is something else (the client gate, a policy)
 *   · a 502 that came from an upstream 403 (the gate), which magpie would
 *     otherwise retry and then retire the account over
 */
export function errorResponse(message, status = 502, code = CODES.upstreamError, extra = {}) {
  const body = {
    error: {
      message: String(message ?? "OmniRush request failed"),
      type: extra.type ?? "upstream_error",
      param: null,
      code: VOCABULARY.has(code) ? code : CODES.upstreamError,
    },
  }
  const headers = { "content-type": "application/json; charset=utf-8" }
  const signInProblem = extra.signIn === "expired"
  const looksLikeAccountProblem = status === 401 || status === 403 || extra.upstreamStatus === 403 || extra.upstreamStatus === 401
  if (looksLikeAccountProblem && !signInProblem) headers["X-Magpie-Sign-In"] = "kept"
  if (extra.retryAfterMs !== undefined) headers["retry-after"] = String(Math.ceil(extra.retryAfterMs / 1000))
  return new Response(JSON.stringify(body), { status, headers })
}

/** The same shape, from a thrown error. */
export function openAiError(error, fallbackStatus = 502) {
  const status = chatErrorStatus(error) || fallbackStatus
  return errorResponse(
    error instanceof Error ? error.message : String(error),
    status,
    errorCode(error),
    {
      type: error?.detail === "maintenance" ? "service_unavailable" : "upstream_error",
      retryAfterMs: error?.retryAfterMs,
      signIn: error?.code === CODES.sessionExpired ? "expired" : "kept",
      // The upstream's own status, when the plugin translated it: a gate
      // refusal arrives as a 403 and leaves as a 502, and the header must
      // still say the account is fine.
      upstreamStatus: Number(error?.status) || 0,
    },
  )
}

/**
 * The error frame a stream sends once it is already 200.
 *
 * The status can no longer change, so it travels inside the payload — that is
 * magpie's only way to know whether to retry (ERROR-CODES §5).
 */
export function streamErrorFrame(error) {
  return sse({
    error: {
      message: error instanceof Error ? error.message : String(error),
      type: "upstream_error",
      code: errorCode(error),
      status: chatErrorStatus(error),
    },
  })
}

/**
 * Map the gateway's refusal vocabulary to statuses magpie can act on.
 *
 * This lives here rather than in one caller because the same refusals arrive on
 * two paths: as an HTTP status (before the stream opens) and as an SSE `error`
 * event (after it already answered 200). Both must classify identically, or the
 * same maintenance window reads as "retry" one way and "bad account" the other.
 *
 * `official_client_required` / `client_not_allowed` are about the client label
 * this plugin claims — another account would hit them identically — so they
 * must not bench the account (502, not 401). `maintenance` is the site being
 * down (503).
 */
export function classify(status, detail, message) {
  const lower = String(detail).toLowerCase()
  const text = String(message)
  const httpStatus = Number(status) || 0
  if (lower === "official_client_required" || lower === "client_not_allowed") {
    return new OmniRushError(
      `OmniRush：上游客户端闸门未通过（${detail}）。若官方 CLI 同时报错，通常是上游在维护（查 https://omnirush.ai/omnirush/public/maintenance）`,
      // Keep the upstream status on the error (so the response can say "this
      // was a 403, but not about your account") while chatErrorStatus maps it
      // to 502 by its detail.
      httpStatus || 403,
      CODES.upstreamError,
      { detail },
    )
  }
  if (lower === "maintenance") {
    return new OmniRushError(
      `OmniRush 正在维护，暂时无法使用模型（${text || "site-wide maintenance"}）。恢复后自动可用：https://omnirush.ai/omnirush/public/maintenance`,
      0,
      CODES.upstreamUnavailable,
      { detail, retryAfterMs: 5 * 60_000 },
    )
  }
  if (httpStatus === 401 || httpStatus === 403) {
    return new OmniRushError(text || `OmniRush：登录态被拒（HTTP ${httpStatus}）`, httpStatus, CODES.sessionExpired, { detail })
  }
  if (httpStatus === 429 || lower.includes("rate_limited") || lower.includes("budget") || lower.includes("exhausted")) {
    return new OmniRushError(text || "OmniRush: rate limited", httpStatus || 429, CODES.rateLimited, { detail, retryAfterMs: 60_000 })
  }
  if (httpStatus === 404 || lower === "model_not_found" || lower === "unsupported_model_endpoint") {
    return new OmniRushError(text || `OmniRush：模型不可用（HTTP ${httpStatus}）`, 404, CODES.modelNotFound, { detail })
  }
  if (lower === "verification_required") {
    return new OmniRushError(
      "OmniRush: this account needs verification before it can use models — https://omnirush.ai/console",
      httpStatus || 403,
      CODES.invalidRequest,
      { detail },
    )
  }
  if (lower === "session_binding_conflict" || lower === "session_model_used") {
    return new OmniRushError(
      `OmniRush: this chat is bound to another model (${detail}). Start a new chat.`,
      httpStatus || 409,
      CODES.invalidRequest,
      { detail },
    )
  }
  if (httpStatus === 400 || httpStatus === 422 || lower === "invalid_request_error" || lower.includes("invalid schema")) {
    return new OmniRushError(text || `OmniRush：请求被拒（HTTP ${httpStatus}）`, httpStatus || 400, CODES.invalidRequest, { detail })
  }
  if (httpStatus === 503 || httpStatus === 504) {
    return new OmniRushError(text || `OmniRush：上游暂时不可用（HTTP ${httpStatus}）`, httpStatus, CODES.upstreamUnavailable, { detail, retryAfterMs: 30_000 })
  }
  if (httpStatus >= 500) {
    return new OmniRushError(text || `OmniRush：上游错误（HTTP ${httpStatus}）`, httpStatus, CODES.upstreamUnavailable, { detail })
  }
  return new OmniRushError(text || `OmniRush：上游错误（HTTP ${httpStatus}）`, httpStatus || 502, CODES.upstreamError, { detail })
}

/**
 * The same classification for an in-stream refusal.
 *
 * Status 0 when the frame carried none: the classifier still keys off the
 * `detail` word, which is what the gateway actually puts there.
 */
export function classifyInStream(status, detail, message) {
  return classify(status, detail, message)
}

export { encoder }
