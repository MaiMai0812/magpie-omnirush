// One chat turn: magpie's chat body → the gateway's Responses stream → the
// chat-completion SSE magpie's SDK reads.
//
// Why the fold happens here rather than in the SDK: OmniRush only serves the
// Responses API (`POST /omnirush/v1/responses`; `/v1/chat/completions` answers
// 404 `unsupported_model_endpoint`). magpie's provider contract, on the other
// hand, is an OpenAI chat-completions endpoint whose body the plugin reads out
// of the SDK's own `fetch`. So this module is the adapter between the two.

import {
  CLIENT_UA,
  CLIENT_LABEL,
  isSessionId,
  newSessionId,
  responsesUrl,
  buildResponsesBody,
  createTranslator,
} from "./omnirush.mjs"
import {
  CODES,
  OmniRushError,
  encoder,
  errorCode,
  jsonResponse,
  openAiError,
  sse,
  streamErrorFrame,
} from "./errors.mjs"

// Imported for use here *and* re-exported: a bare `export … from` would make the
// name visible to importers while leaving it undefined inside this module,
// which surfaces as a ReferenceError on the first non-2xx answer.
import { classify } from "./errors.mjs"

export { classify }

const FIRST_TOKEN_TIMEOUT_MS = 120_000
const CHUNK_TIMEOUT_MS = 120_000

/** Read the SDK's request body whether it arrived as a string, bytes or a stream. */
export async function bodyText(input, init) {
  if (typeof init?.body === "string") return init.body
  if (init?.body instanceof Uint8Array) return new TextDecoder().decode(init.body)
  if (init?.body && typeof init.body.getReader === "function") {
    const reader = init.body.getReader()
    const decoder = new TextDecoder()
    let out = ""
    for (;;) {
      const { done, value } = await reader.read()
      if (done) break
      out += decoder.decode(value, { stream: true })
    }
    return out
  }
  if (typeof Request !== "undefined" && input instanceof Request) return input.clone().text()
  return ""
}

/**
 * Chat sessions, one per conversation.
 *
 * The gateway keys a chat's model binding and context-wrap reserve on
 * X-OmniRush-Session-Id, so it has to stay the same across a conversation's
 * turns and differ between conversations. Nothing in the SDK body names a
 * conversation, so the key is "the same opening message" — the first user turn,
 * which is stable for the life of a chat and unique per chat.
 */
export function sessionKeyOf(chat) {
  const messages = Array.isArray(chat?.messages) ? chat.messages : []
  for (const message of messages) {
    if (message?.role !== "user") continue
    const text =
      typeof message.content === "string"
        ? message.content
        : Array.isArray(message.content)
          ? message.content.map((block) => (block && block.type === "text" ? String(block.text ?? "") : "")).join("\n")
          : ""
    if (text.trim() !== "") return text.slice(0, 400)
  }
  return ""
}

export function createSessionStore({ limit = 500 } = {}) {
  const byKey = new Map()
  return {
    /** The session id for this conversation, made on first sight. */
    idFor(chat) {
      const key = sessionKeyOf(chat)
      const hit = byKey.get(key)
      if (hit !== undefined) {
        // Refresh recency so the trim below drops cold chats first.
        byKey.delete(key)
        byKey.set(key, hit)
        return hit
      }
      const id = newSessionId()
      byKey.set(key, id)
      while (byKey.size > limit) byKey.delete(byKey.keys().next().value)
      return id
    },
    size() {
      return byKey.size
    },
  }
}

/**
 * POST the turn and hand back the upstream Response.
 *
 * The headers are the client gate (module note in omnirush.mjs): bare product
 * UA, `X-OmniRush-Client: cli/<version>`, and a shape-valid session id. The
 * session id is the one piece that cannot be omitted — without it the gateway
 * answers `official_client_required` even for the official client's own UA.
 *
 * Why `node:https` is not used here (unlike a signature-carrying provider):
 * nothing in this request is signed, so magpie's own transport — and its
 * proxy handling — stays in play.
 */
export async function openTurn({ credential, chat, sessionId, fetchImpl = fetch, signal }) {
  const body = buildResponsesBody(chat, { sessionId })
  const headers = {
    "content-type": "application/json",
    accept: "text/event-stream",
    "user-agent": CLIENT_UA,
    "x-omnirush-client": CLIENT_LABEL,
    authorization: `Bearer ${credential.deviceToken}`,
  }
  if (isSessionId(sessionId)) headers["x-omnirush-session-id"] = sessionId

  let response
  try {
    response = await fetchImpl(responsesUrl(credential), {
      method: "POST",
      headers,
      body: JSON.stringify(body),
      ...(signal === undefined ? {} : { signal }),
    })
  } catch (error) {
    if (signal?.aborted === true) throw error
    throw new OmniRushError(
      `OmniRush：请求未发出（${error instanceof Error ? error.message : String(error)}）`,
      0,
      CODES.upstreamUnavailable,
      { cause: error },
    )
  }

  if (!response.ok) throw await errorOfResponse(response)
  return response
}

/** A non-2xx answer, in this channel's own error vocabulary. */
export async function errorOfResponse(response) {
  const text = await response.text().catch(() => "")
  const status = response.status
  let detail = ""
  let message = text.slice(0, 400)
  try {
    const parsed = JSON.parse(text)
    if (typeof parsed.detail === "string") {
      detail = parsed.detail
      message = parsed.detail
    } else if (parsed.detail && typeof parsed.detail === "object") {
      if (typeof parsed.detail.code === "string") detail = parsed.detail.code
      if (typeof parsed.detail.message === "string") message = parsed.detail.message
    } else if (typeof parsed.error === "string") {
      detail = parsed.error
      message = parsed.error
    } else if (parsed.error && typeof parsed.error === "object") {
      if (typeof parsed.error.code === "string") detail = parsed.error.code
      if (typeof parsed.error.message === "string") message = parsed.error.message
    }
  } catch {}
  return classify(status, detail, message)
}

/**
 * Map the gateway's refusal vocabulary to statuses magpie can act on.
 *
 * Re-exported from errors.mjs so both the HTTP path here and the in-stream path
 * in the translator share one classifier — the same maintenance window must not
 * read as "retry" one way and "bad account" the other.
 */

/**
 * Run one turn and answer the SDK with a chat-completion SSE stream.
 *
 * Errors before the first byte are reported as a real HTTP status so magpie can
 * switch account or model. Once the stream is open a status change is
 * impossible, so a failure travels as an error frame carrying its own status
 * (ERROR-CODES §5) — the only way magpie learns to retry.
 */
export async function streamTurn({ credential, chat, sessionId, fetchImpl = fetch, signal }) {
  let response
  try {
    response = await openTurn({ credential, chat, sessionId, fetchImpl, signal })
  } catch (error) {
    return openAiError(error)
  }
  const upstream = response.body
  if (upstream === null) {
    return openAiError(new OmniRushError("OmniRush：上游没有响应体", 0, CODES.upstreamUnavailable))
  }

  const modelId = String(chat?.model ?? "")
  const translator = createTranslator(modelId)
  const reader = upstream.getReader()
  const decoder = new TextDecoder()
  let buffer = ""
  let settled = false

  const stream = new ReadableStream({
    start(controller) {
      const emit = (payload) => {
        if (settled) return
        controller.enqueue(encoder.encode(typeof payload === "string" ? sse(payload) : sse(payload)))
      }
      const fail = (error) => {
        if (settled) return
        settled = true
        controller.enqueue(encoder.encode(streamErrorFrame(error)))
        controller.close()
      }
      const handlePayload = (payload) => {
        if (payload === "[DONE]") return
        let frame
        try {
          frame = JSON.parse(payload)
        } catch {
          return
        }
        const chunks = translator.accept(frame)
        for (const item of chunks) emit(item)
      }

      const pump = async () => {
        let firstTokenSeen = false
        let watchdog
        const arm = (ms) => {
          clearTimeout(watchdog)
          watchdog = setTimeout(() => {
            const error = new OmniRushError(
              `OmniRush：${firstTokenSeen ? "流已中断" : "等待首个输出"}超过 ${Math.round(ms / 1000)} 秒`,
              0,
              CODES.upstreamTimeout,
            )
            void reader.cancel().catch(() => {})
            fail(error)
          }, ms)
          // A pending watchdog must not hold the process open.
          watchdog.unref?.()
        }
        try {
          arm(FIRST_TOKEN_TIMEOUT_MS)
          for (;;) {
            const { done, value } = await reader.read()
            if (done) break
            buffer += decoder.decode(value, { stream: true })
            let at = buffer.indexOf("\n")
            while (at >= 0) {
              const line = buffer.slice(0, at).replace(/\r$/, "")
              buffer = buffer.slice(at + 1)
              if (line.startsWith("data:")) {
                const payload = line.slice(5).trim()
                if (payload !== "") {
                  handlePayload(payload)
                  if (!firstTokenSeen && !settled) {
                    firstTokenSeen = true
                    arm(CHUNK_TIMEOUT_MS)
                  }
                }
              }
              at = buffer.indexOf("\n")
            }
          }
          const tail = buffer.trim()
          if (tail !== "" && !settled) {
            for (const line of tail.split("\n")) {
              const clean = line.replace(/\r$/, "")
              if (!clean.startsWith("data:")) continue
              const payload = clean.slice(5).trim()
              if (payload !== "") handlePayload(payload)
            }
          }
          if (!settled) {
            settled = true
            for (const item of translator.close()) controller.enqueue(encoder.encode(sse(item)))
            controller.close()
          }
        } catch (error) {
          // A frame the translator refused (an upstream `error` event) is a
          // real failure even though the HTTP status was already 200.
          fail(error instanceof OmniRushError ? error : new OmniRushError(
            `OmniRush：流解析失败（${error instanceof Error ? error.message : String(error)}）`,
            0,
            CODES.upstreamError,
            { cause: error },
          ))
        } finally {
          clearTimeout(watchdog)
          try {
            reader.releaseLock()
          } catch {}
        }
      }
      void pump()
    },
    cancel(reason) {
      settled = true
      void reader.cancel(reason).catch(() => {})
    },
  })

  return new Response(stream, {
    status: 200,
    headers: {
      "content-type": "text/event-stream; charset=utf-8",
      "cache-control": "no-cache",
      connection: "keep-alive",
    },
  })
}

/**
 * The non-streaming form of the same turn.
 *
 * Rarely used (the SDK streams), but a `stream:false` client must not get a
 * stream: collecting the same chunks keeps one parser authoritative.
 */
export async function completeTurn({ credential, chat, sessionId, fetchImpl = fetch, signal }) {
  let response
  try {
    response = await openTurn({ credential, chat, sessionId, fetchImpl, signal })
  } catch (error) {
    return openAiError(error)
  }
  const combined = await collect(response.body, chat?.model)
  return jsonResponse(combined)
}

async function collect(upstream, model) {
  const content = []
  const reasoning = []
  const calls = new Map()
  let usage
  let finish = "stop"
  if (upstream !== null) {
    const reader = upstream.getReader()
    const decoder = new TextDecoder()
    let buffer = ""
    const handle = (payload) => {
      if (payload === "[DONE]") return
      let frame
      try {
        frame = JSON.parse(payload)
      } catch {
        return
      }
      if (frame?.type === "response.output_text.delta" && typeof frame.delta === "string") content.push(frame.delta)
      else if (typeof frame?.type === "string" && frame.type.includes("reasoning") && typeof frame.delta === "string") reasoning.push(frame.delta)
      else if (frame?.type === "response.output_item.added" && frame.item?.type === "function_call") {
        const id = frame.item.call_id ?? frame.item.id ?? `call_${calls.size}`
        calls.set(id, { id, type: "function", function: { name: frame.item.name ?? "", arguments: "" } })
      } else if (frame?.type === "response.function_call_arguments.delta") {
        const index = Number(frame.output_index) || 0
        const slot = [...calls.values()][index]
        if (slot && typeof frame.delta === "string") slot.function.arguments += frame.delta
      } else if (frame?.type === "response.completed" || frame?.type === "response.incomplete") {
        const raw = frame.response?.usage
        if (raw) {
          const input = Number(raw.input_tokens) || 0
          const output = Number(raw.output_tokens) || 0
          usage = { prompt_tokens: input, completion_tokens: output, total_tokens: input + output }
        }
        if (calls.size > 0) finish = "tool_calls"
      } else if (frame?.type === "error") {
        throw new OmniRushError(String(frame.error?.message ?? frame.detail ?? "OmniRush: upstream error"), 0, CODES.upstreamError)
      }
    }
    for (;;) {
      const { done, value } = await reader.read()
      if (done) break
      buffer += decoder.decode(value, { stream: true })
      let at = buffer.indexOf("\n")
      while (at >= 0) {
        const line = buffer.slice(0, at).replace(/\r$/, "")
        buffer = buffer.slice(at + 1)
        if (line.startsWith("data:")) {
          const payload = line.slice(5).trim()
          if (payload !== "") handle(payload)
        }
        at = buffer.indexOf("\n")
      }
    }
  }
  const message = { role: "assistant", content: content.join("") || null }
  if (reasoning.length > 0) message.reasoning_content = reasoning.join("")
  if (calls.size > 0) message.tool_calls = [...calls.values()]
  return {
    id: `chatcmpl-omnirush-${Date.now().toString(36)}`,
    object: "chat.completion",
    created: Math.floor(Date.now() / 1000),
    model: String(model ?? ""),
    choices: [{ index: 0, message, finish_reason: finish }],
    ...(usage === undefined ? {} : { usage }),
  }
}

export { errorCode, jsonResponse }
