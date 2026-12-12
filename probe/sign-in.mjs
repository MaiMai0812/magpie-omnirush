// Sign the installed plugin in with the credential DSH already holds.
//
// Why not the device flow: the account is already approved on this machine, and
// re-approving would create a second device entry on the site for no reason.
// This writes the same auth record the plugin's own paste path produces — and
// proves the plugin's parsing by round-tripping it through the installed copy.
//
// Read-only on the site: /device/me once, to confirm the token and pick up the
// email. Nothing is revoked or rotated.

import fs from "node:fs"
import os from "node:os"
import path from "node:path"

const CFG = path.join(os.homedir(), ".config", "magpie")
const CREDENTIALS = path.join(os.homedir(), ".dsh", ".credentials.yaml")
const INSTALLED = path.join(CFG, "plugins", "node_modules", "magpie-omnirush", "lib", "omnirush.mjs")

const { parseCredential, serializeCredential, fetchMe } = await import(`file:///${INSTALLED.replaceAll("\\", "/")}`)

// Read the DSH credential without ever letting it into a log.
const yaml = fs.readFileSync(CREDENTIALS, "utf8")
const match = yaml.match(/OMNIRUSH_ACCOUNT_[0-9A-F]+:\s*'([^']+)'/)
if (!match) throw new Error("no OMNIRUSH_ACCOUNT_* credential in DSH's store")
const source = JSON.parse(match[1])

// Through the plugin's own parser, so a shape it cannot read fails here rather
// than at the first model request.
const credential = parseCredential(source)
if (credential === undefined) throw new Error("the plugin cannot parse this credential")
if (credential.email === undefined) {
  const me = await fetchMe(credential)
  if (typeof me.email === "string") credential.email = me.email
}
console.log(`account: ${credential.email ?? "(no email)"}`)
console.log(`expires: ${new Date(credential.expiresAt ?? 0).toISOString()}`)
console.log(`refreshable: ${credential.refreshToken !== undefined}`)

const authPath = path.join(CFG, "plugin-auth.json")
const auth = JSON.parse(fs.readFileSync(authPath, "utf8"))
const record = {
  type: "oauth",
  access: credential.deviceToken,
  refresh: credential.refreshToken ?? "",
  expires: credential.expiresAt ?? 0,
  credential: serializeCredential(credential),
  accountId: credential.email,
  uid: credential.email,
  metadata: { ...credential, credential: serializeCredential(credential) },
}
const existed = Object.prototype.hasOwnProperty.call(auth, "omnirush")
auth.omnirush = record
// atomic: a half-written auth store loses every other account too
const tmp = `${authPath}.tmp-${process.pid}`
fs.writeFileSync(tmp, JSON.stringify(auth, null, 2))
fs.renameSync(tmp, authPath)

// logins.json is the account list the UI reads; without it the provider has a
// credential but no card.
const loginsPath = path.join(CFG, "logins.json")
const logins = JSON.parse(fs.readFileSync(loginsPath, "utf8"))
const has = Array.isArray(logins) && logins.some((entry) => entry.agent === "plugin:omnirush")
if (!has) {
  logins.push({
    id: [...crypto.getRandomValues(new Uint8Array(8))].map((b) => b.toString(16).padStart(2, "0")).join(""),
    agent: "plugin:omnirush",
    user: credential.email ?? "OmniRush",
    plan: "OmniRush",
    seen: new Date().toISOString(),
    on: true,
    auth: "omnirush",
    home: "omnirush",
  })
  const tmp2 = `${loginsPath}.tmp-${process.pid}`
  fs.writeFileSync(tmp2, JSON.stringify(logins, null, 2))
  fs.renameSync(tmp2, loginsPath)
}

console.log(`plugin-auth.json: ${existed ? "updated" : "added"} Omnirush`)
console.log(`logins.json: ${has ? "entry kept" : "entry added"}`)
