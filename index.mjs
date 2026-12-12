// OmniRush (omnirush.ai) as a magpie provider.
//
// One provider, five hooks. The shape magpie calls is an OpenAI-compatible chat
// endpoint, so `loader` hands back a `fetch` that reads the SDK's body and
// answers it from OmniRush's Responses API (see lib/chat.mjs for why).
//
// Sign-in is the site's device flow: ask for a code, open the console page,
// poll. `authorize()` returns immediately with the URL and polls inside
// `callback` — waiting inside authorize would deadlock magpie's sign-in
// (HOOKS 四 陷阱 1).

import {
  BASE,
  CODES,
  CLIENT_LABEL,
  CONSOLE_URL,
  MODELS_PATH,
  PROVIDER,
  PROVIDER_NAME,
  OmniRushError,
  bindSession,
  decodeModels,
  errorResponse,
  fetchMaintenance,
  fetchMe,
  fetchModelCatalog,
  fetchStrictSessions,
  gatewayBase,
  hasDeviceToken,
  newSessionId,
  parseCredential,
  pollDeviceToken,
  refreshCredential,
  serializeCredential,
  startDeviceAuthorization,
  tokenFresh,
  usageCard,
} from "./lib/omnirush.mjs"
import { bodyText, completeTurn, createSessionStore, sessionKeyOf, streamTurn } from "./lib/chat.mjs"
import { errorCode, openAiError } from "./lib/errors.mjs"

const NAME = PROVIDER_NAME
const SDK = "@ai-sdk/openai-compatible"

/**
 * The first-paint catalog.
 *
 * These are the two models the site serves as of 2026-12-13, with the windows
 * and effort levels read off GET /omnirush/v1/models. They exist so a fresh
 * install shows models before anyone signs in (an empty `config.models` reads
 * as "the plugin did not install", HOOKS 十三) — `provider.models` replaces
 * them with the live catalog per account.
 */
const MODELS = [
  {
    id: "gpt-6-astra",
    name: "GPT 6.2 Astra",
    context: 400_000,
    output: 128_000,
    image: true,
    tools: true,
    levels: ["low", "high", "xhigh", "max"],
  },
  {
    id: "gpt-6.2-sol",
    name: "GPT 6.2 Sol",
    context: 400_000,
    output: 128_000,
    image: true,
    tools: true,
    levels: ["low", "high", "xhigh", "max"],
  },
]

const EFFORT_NAMES = { low: "低", medium: "中", high: "高", xhigh: "极高", max: "最大" }

/**
 * The icon, for both the provider card (via `auth.icon`) and the plugin card
 * (via package.json `magpie.icon` — they are separate lookups, HOOKS 九).
 */
const ICON =
  "data:image/svg+xml;base64," +
  Buffer.from(
    `<svg width="32" height="32" viewBox="0 0 32 32" fill="none" xmlns="http://www.w3.org/2000/svg">` +
      `<rect width="32" height="32" rx="7" fill="#101828"/>` +
      `<path d="M16 6a10 10 0 1 0 0 20 10 10 0 0 0 0-20Zm0 3.2a6.8 6.8 0 1 1 0 13.6 6.8 6.8 0 0 1 0-13.6Z" fill="#FFFFFF"/>` +
      `<path d="M15 11h2v5.4l4 2.3-1 1.7-5-2.9V11Z" fill="#22D3EE"/>` +
      `</svg>`,
  ).toString("base64")

/** `config` hook shape: `tool_call` (underscored) and `modalities` live here. */
function configModel(model) {
  return {
    name: model.name,
    limit: { context: model.context ?? 0, output: model.output ?? 0 },
    tool_call: model.tools !== false,
    attachment: model.image === true,
    reasoning: Array.isArray(model.levels) && model.levels.length > 0,
    modalities: {
      input: model.image === false ? ["text"] : ["text", "image"],
      output: ["text"],
    },
    ...(model.levels && model.levels.length > 0 ? { variants: Object.fromEntries(model.levels.map((level) => [level, {}])) } : {}),
  }
}

/** `provider.models` shape: OpenCode's `Model`, so `toolcall` (no underscore). */
function runtimeModel(model) {
  const image = model.image === true
  const levels = Array.isArray(model.levels) ? model.levels : []
  return {
    id: model.id,
    providerID: PROVIDER,
    name: model.name || model.id,
    api: { id: model.id, url: `${BASE}${MODELS_PATH.replace(/\/models$/, "")}`, npm: SDK },
    status: "active",
    headers: {},
    options: {},
    cost: { input: 0, output: 0, cache: { read: 0, write: 0 } },
    // 0 = "ask the model library", never a guessed window (HOOKS 十一之三).
    limit: { context: model.context > 0 ? model.context : 0, output: model.output > 0 ? model.output : 0 },
    capabilities: {
      temperature: true,
      reasoning: levels.length > 0,
      attachment: image,
      toolcall: model.tools !== false,
      // All five modality keys are written out: omitting one is not "text", it
      // is "the vendor said nothing", and magpie then guesses from the id.
      input: { text: true, image, audio: false, video: false, pdf: false },
      output: { text: true, image: false, audio: false, video: false, pdf: false },
      interleaved: false,
    },
    modalities: { input: image ? ["text", "image"] : ["text"], output: ["text"] },
    release_date: "",
    variants: levels.length > 0 ? Object.fromEntries(levels.map((level) => [level, {}])) : {},
    free: true,
  }
}

/** A credential, renewed in place when it is due. Returns undefined when unusable. */
function makeResolver(client, log) {
  const renew = async (credential, fetchImpl = fetch) => {
    if (!credential?.refreshToken) return credential
    if (tokenFresh(credential)) return credential
    try {
      const next = await refreshCredential(credential, { fetchImpl })
      await save(client, next)
      return next
    } catch (error) {
      await log("warn", `omnirush: token renewal failed (${error?.message ?? error})`)
      // Keep using the old token: it may still be inside its grace window, and
      // the probe that follows reports the real failure.
      return credential
    }
  }
  return { renew }
}

/** Write a renewed credential back to the account magpie is currently using. */
async function save(client, credential) {
  try {
    await client?.auth?.set?.({
      path: { id: PROVIDER },
      body: {
        type: "oauth",
        access: credential.deviceToken,
        refresh: credential.refreshToken ?? "",
        expires: credential.expiresAt ?? 0,
        credential: serializeCredential(credential),
        accountId: credential.email ?? undefined,
        metadata: { ...credential, credential: serializeCredential(credential) },
      },
    })
  } catch {
    // A failed write costs a re-renewal, not the request.
  }
}

export const OmniRushPlugin = async ({ client } = {}) => {
  const log = async (level, message) => {
    try {
      await client?.app?.log?.({ body: { service: PROVIDER, level, message } })
    } catch {}
  }

  const { renew } = makeResolver(client, log)
  const sessions = createSessionStore()

  /** Every credential shape magpie may hold, in one place. */
  const credentialOf = (auth) => {
    if (!auth || typeof auth !== "object") return undefined
    const parsed = parseCredential(auth.metadata?.credential) ?? parseCredential(auth.credential) ?? parseCredential(auth)
    if (parsed === undefined) return undefined
    // magpie keeps the pair on the account record; prefer it when the stored
    // blob is older than the last renewal.
    if (parsed.deviceToken === undefined && typeof auth.access === "string") parsed.deviceToken = auth.access
    if (parsed.refreshToken === undefined && typeof auth.refresh === "string" && auth.refresh !== "") parsed.refreshToken = auth.refresh
    if (parsed.expiresAt === undefined && typeof auth.expires === "number") parsed.expiresAt = auth.expires
    return parsed
  }

  const usage = async (getAuth) => {
    const credential = credentialOf(await getAuth())
    if (!hasDeviceToken(credential)) return { windows: [], error: "尚未登录 OmniRush" }
    try {
      const fresh = await renew(credential)
      const me = await fetchMe(fresh)
      return { ...usageCard(me), signIn: "kept" }
    } catch (error) {
      if (error instanceof OmniRushError && error.code === CODES.sessionExpired) {
        return { windows: [], error: "OmniRush 登录态已失效，请重新登录", signIn: "expired" }
      }
      return { windows: [], error: error?.message ?? String(error) }
    }
  }

  return {
    config: async (cfg) => {
      cfg.provider ??= {}
      const was = cfg.provider[PROVIDER] ?? {}
      cfg.provider[PROVIDER] = {
        name: NAME,
        npm: SDK,
        api: gatewayBase(undefined),
        // Static first paint; `provider.models` overwrites it per account.
        models: {
          ...Object.fromEntries(MODELS.map((model) => [model.id, configModel(model)])),
          ...(was.models ?? {}),
        },
        ...(was.name === undefined ? {} : { name: was.name }),
      }
    },

    auth: {
      provider: PROVIDER,
      icon: ICON,
      // The gateway throttles per account; four in flight is what the official
      // engine keeps and what the wrap reserves are sized for.
      maxConcurrency: 4,
      // Tokens last an hour; renew with five minutes to spare so a turn never
      // starts on an expiring token.
      refreshLead: 5 * 60_000,
      usage,

      methods: [
        {
          // Browser device flow: magpie opens the console page and waits for
          // the user to approve; the poll runs in `callback`.
          type: "oauth",
          label: "使用浏览器登录 OmniRush（设备码）",
          async authorize() {
            let flow
            try {
              flow = await startDeviceAuthorization({
                deviceName: `magpie on ${process.platform === "win32" ? "Windows" : process.platform}`,
              })
            } catch (error) {
              return { type: "failed", error: error?.message ?? String(error) }
            }
            return {
              url: flow.verificationUrl,
              instructions: `在打开的页面里确认设备码 ${flow.userCode}，然后点「允许」。magpie 会自动等到登录完成。`,
              method: "auto",
              async callback() {
                let credential
                try {
                  credential = await pollDeviceToken(flow.deviceCode, {
                    intervalMs: flow.intervalMs,
                    timeoutMs: Math.max(60_000, flow.expiresIn * 1000),
                  })
                } catch (error) {
                  return { type: "failed", error: error?.message ?? String(error) }
                }
                return succeed(await withEmail(credential))
              },
            }
          },
        },
        {
          // Paste path: the credential JSON from DSH's omnirush.json, or a bare
          // device token. Kept because a user already signed in elsewhere should
          // not have to re-approve a device.
          type: "api",
          label: "粘贴 OmniRush 凭据（DSH 的 omnirush.json 凭据，或设备令牌 omnirush-…）",
          prompts: [
            {
              type: "password",
              key: "credential",
              message: "粘贴 omnirush 的凭据 JSON（含 deviceToken / refreshToken），或直接粘设备令牌",
              placeholder: "omnirush-8b38e2c5…",
              validate: (value) => (String(value ?? "").trim() ? undefined : "凭据不能为空"),
            },
          ],
          async authorize(inputs) {
            const raw = String(inputs?.credential ?? "").trim()
            const parsed = parseCredential(raw)
            if (parsed === undefined) return { type: "failed", error: "读不出设备令牌：需要一个 omnirush-… 令牌或含 deviceToken 的 JSON" }
            let credential = parsed
            try {
              if (!hasDeviceToken(credential)) {
                credential = await refreshCredential(credential)
                return succeed(await withEmail(credential))
              }
              // Prove the token before storing it: a dead paste that "succeeds"
              // only fails later, on a model call the user blames on the model.
              const me = await fetchMe(credential)
              const email = typeof me.email === "string" ? me.email.trim() : ""
              if (credential.email === undefined && email !== "") credential = { ...credential, email }
              return succeed(credential)
            } catch (error) {
              if (error?.code === CODES.sessionExpired && credential.refreshToken !== undefined) {
                try {
                  const renewed = await refreshCredential(credential)
                  return succeed(await withEmail(renewed))
                } catch (renewError) {
                  return { type: "failed", error: renewError?.message ?? String(renewError) }
                }
              }
              return { type: "failed", error: error?.message ?? String(error) }
            }
          },
        },
      ],

      async refresh(auth) {
        const credential = credentialOf(auth)
        if (!credential?.refreshToken) return undefined
        try {
          const renewed = await refreshCredential(credential)
          return {
            access: renewed.deviceToken,
            refresh: renewed.refreshToken ?? credential.refreshToken,
            expires: renewed.expiresAt ?? 0,
            credential: serializeCredential(renewed),
            metadata: { ...renewed, credential: serializeCredential(renewed) },
          }
        } catch (error) {
          // A refresh token the server refuses is the one case where the
          // account really is signed out; anything else (503, network) is not.
          if (error instanceof OmniRushError && error.code === CODES.sessionExpired) {
            throw Object.assign(error, { signIn: "expired" })
          }
          throw error
        }
      },

      async loader(getAuth) {
        let credential = credentialOf(await getAuth())
        if (!hasDeviceToken(credential)) return {}
        credential = await renew(credential)
        const strict = await fetchStrictSessions(credential)
        const bound = new Set()

        return {
          baseURL: gatewayBase(credential),
          apiKey: credential.deviceToken,
          headers: { "user-agent": "omnirush", "x-omnirush-client": CLIENT_LABEL },
          async fetch(input, init = {}) {
            const url = typeof input === "string" ? input : input instanceof URL ? input.href : input?.url
            let path = ""
            try {
              path = new URL(url).pathname
            } catch {
              return errorResponse("OmniRush: bad request URL", 400, CODES.invalidRequest)
            }
            if (!/\/responses\/?$/.test(path) && !/\/chat\/completions\/?$/.test(path)) {
              return errorResponse(`OmniRush: only chat completions are served (${path})`, 501, CODES.notImplemented)
            }
            let chat
            try {
              chat = JSON.parse(await bodyText(input, init))
            } catch {
              return errorResponse("OmniRush: the request body is not a chat completion", 400, CODES.invalidRequest)
            }
            if (!chat || typeof chat !== "object" || Array.isArray(chat)) {
              return errorResponse("OmniRush: the request body is not a chat completion", 400, CODES.invalidRequest)
            }

            const sessionId = sessions.idFor(chat)
            // Bind the chat once, when the server asks clients to (capabilities'
            // strict_sessions.bind). A refusal here is the user's to fix, so it
            // travels as a real status instead of a failed stream.
            if (strict !== null && !bound.has(sessionKeyOf(chat))) {
              const binding = await bindSession(credential, {
                sessionId,
                model: String(chat.model ?? ""),
                mode: "native",
                path: strict.path,
                fetchImpl: fetch,
              }).catch(() => ({ state: "not-bound" }))
              if (binding.state === "held") {
                return errorResponse(binding.message, 409, CODES.invalidRequest)
              }
              bound.add(sessionKeyOf(chat))
            }

            const input2 = {
              credential,
              chat,
              sessionId,
              fetchImpl: fetch,
              signal: init.signal,
            }
            if (chat.stream === false) return completeTurn(input2)
            return streamTurn(input2)
          },
        }
      },
    },

    provider: {
      id: PROVIDER,
      async models(provider, context = {}) {
        const have = provider?.models ?? {}
        let credential = credentialOf(context?.auth)
        if (!hasDeviceToken(credential)) {
          // No account yet: keep whatever is configured (the static table).
          return have
        }
        try {
          credential = await renew(credential)
          const rows = await fetchModelCatalog(credential)
          // An empty catalog is a failure, not "this account has no models":
          // returning {} here would empty the picker.
          if (rows.length === 0) return have
          return Object.fromEntries(rows.map((model) => [model.id, runtimeModel(model)]))
        } catch (error) {
          await log("warn", `omnirush: catalog refresh failed (${error?.message ?? error})`)
          return have
        }
      },
    },
  }

  /** The success payload, identical from both sign-in paths. */
  function succeed(credential) {
    const email = credential.email
    return {
      type: "success",
      access: credential.deviceToken,
      refresh: credential.refreshToken ?? "",
      expires: credential.expiresAt ?? 0,
      credential: serializeCredential(credential),
      // A name a human can tell apart: the signed-in email, never a device id.
      ...(typeof email === "string" && email.trim() !== "" ? { accountId: email, uid: email } : {}),
      metadata: { ...credential, credential: serializeCredential(credential) },
    }
  }

  /**
   * Fill in the account's email before it is stored.
   *
   * Why this is not optional: the card's account name comes from `accountId`,
   * and /device/token does not carry an email — only /device/me does. Storing
   * the credential without one leaves the card showing the provider name, so a
   * user with two accounts cannot tell them apart. A failure here must not fail
   * the sign-in: the token is already good, and `usage` fills the name in on the
   * next card refresh anyway.
   */
  async function withEmail(credential) {
    if (typeof credential.email === "string" && credential.email.trim() !== "") return credential
    try {
      const me = await fetchMe(credential)
      const email = typeof me.email === "string" ? me.email.trim() : ""
      if (email === "") return credential
      return { ...credential, email }
    } catch (error) {
      await log("warn", `omnirush: could not read the account email (${error?.message ?? error})`)
      return credential
    }
  }
}

export const _internal = {
  MODELS,
  PROVIDER,
  CONFIG_BASE: `${BASE}${MODELS_PATH.replace(/\/models$/, "")}`,
  configModel,
  runtimeModel,
  usageCard,
  decodeModels,
  parseCredential,
  ICON,
}

export default { id: PROVIDER, server: OmniRushPlugin }
