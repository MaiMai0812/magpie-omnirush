// Install magpie-omnirush into Magpie's plugin store and check it landed.
//
// Why this writes config files by hand instead of shelling out to
// `magpie plugin add`: the add command fetches from a git remote, and this
// plugin is not pushed yet. It registers the same two entries `add` would —
// plugins.json (what is enabled) and plugins/package.json (the dependency the
// installer resolves) — then lets Magpie's own installer do the fetching.
//
// Safety: backs up every file it touches, stops the app first (a running
// Magpie rewrites these files from memory), and re-reads the result.

import fs from "node:fs"
import path from "node:path"
import os from "node:os"
import { fileURLToPath } from "node:url"
import { execFileSync, spawn } from "node:child_process"

const CFG = path.join(os.homedir(), ".config", "magpie")
const SPEC = "github:MaiMai0812/magpie-omnirush"
const DEP_NAME = "magpie-omnirush"
const GATEWAY = "http://127.0.0.1:3425"
const MAGPIE = "D:/IT/magpie/magpie.exe"
// fileURLToPath, not a hand-rolled replace: the path has Chinese characters and
// `new URL().pathname` hands those back percent-encoded.
const PROJECT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..")

const read = (file) => JSON.parse(fs.readFileSync(file, "utf8"))
const write = (file, value) => {
  // Atomic: a half-written config would make Magpie start with no plugins.
  const tmp = `${file}.tmp-${process.pid}`
  fs.writeFileSync(tmp, `${JSON.stringify(value, null, 2)}\n`)
  fs.renameSync(tmp, file)
}

const stamp = new Date().toISOString().replace(/[:.]/g, "-")
const backupDir = path.join(PROJECT, "probe", "out", `install-${stamp}`)
fs.mkdirSync(backupDir, { recursive: true })

const pluginsPath = path.join(CFG, "plugins.json")
const pkgPath = path.join(CFG, "plugins", "package.json")
const touched = [pluginsPath, pkgPath, path.join(CFG, "plugin-loaded.json"), path.join(CFG, "plugin-auth.json")]
for (const file of touched) {
  if (fs.existsSync(file)) fs.copyFileSync(file, path.join(backupDir, path.basename(file)))
}
console.log(`backup → ${backupDir}`)

// Stop the app: it holds these files in memory and rewrites them on exit.
try {
  const status = await (await fetch(`${GATEWAY}/`)).json()
  if (status?.pid) {
    execFileSync("taskkill", ["/PID", String(status.pid), "/T", "/F"], { stdio: "ignore" })
    console.log(`stopped magpie pid ${status.pid}`)
  }
} catch {
  console.log("magpie not running; installing cold")
}
await new Promise((resolve) => setTimeout(resolve, 1500))

// plugins.json — the entry that says "this plugin is on".
const plugins = read(pluginsPath)
const existing = plugins.plugins.find((entry) => String(entry.spec).includes("magpie-omnirush"))
if (existing) {
  existing.spec = SPEC
  existing.autoUpdate = "on"
  console.log("plugins.json: entry updated")
} else {
  plugins.plugins.push({ spec: SPEC, autoUpdate: "on" })
  console.log("plugins.json: entry added")
}
write(pluginsPath, plugins)

// Install through magpie's own command, not by editing dependencies by hand.
//
// Why: writing plugins/package.json only declares the dependency — something
// still has to run the resolver. `plugin add` does both (and records it in
// bun.lock), and it is idempotent, so running it over an existing entry just
// brings it up to date.
try {
  const out = execFileSync(MAGPIE, ["plugin", "add", SPEC], { encoding: "utf8", cwd: path.dirname(MAGPIE) })
  const line = out.split("\n").find((row) => row.includes("magpie-omnirush")) ?? out.split("\n")[0]
  console.log(`plugin add: ${line.trim()}`)
} catch (error) {
  // A failed add is not fatal here: the verify block below reports what the
  // installed tree actually looks like, which is the fact that matters.
  console.log(`plugin add reported: ${String(error.stdout ?? error.message).split("\n")[0]}`)
}

// Start it again and wait for the gateway.
const child = spawn(MAGPIE, ["tray"], { detached: true, stdio: "ignore", cwd: path.dirname(MAGPIE), windowsHide: true })
child.unref()
console.log(`started magpie pid ${child.pid}`)

let ready = false
for (let i = 0; i < 240; i++) {
  await new Promise((resolve) => setTimeout(resolve, 1000))
  try {
    const status = await (await fetch(`${GATEWAY}/`)).json()
    if (status?.version) {
      console.log(`gateway ready: pid ${status.pid} version ${status.version}`)
      ready = true
      break
    }
  } catch {}
}
if (!ready) throw new Error("the gateway never came up")
// The installer runs after the gateway answers; give it time to resolve the git dep.
await new Promise((resolve) => setTimeout(resolve, 8000))

const installed = path.join(CFG, "plugins", "node_modules", DEP_NAME)
const loaded = fs.existsSync(path.join(CFG, "plugin-loaded.json"))
  ? read(path.join(CFG, "plugin-loaded.json"))
  : undefined
const rows = Array.isArray(loaded?.plugins) ? loaded.plugins : []
const row = rows.find((entry) => JSON.stringify(entry).includes("omnirush"))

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

check(fs.existsSync(installed), "the package is installed on disk", installed)
if (fs.existsSync(installed)) {
  const files = fs.readdirSync(installed)
  check(files.includes("index.mjs"), "index.mjs is there")
  check(files.includes("lib"), "lib/ is there")
  const installedPkg = read(path.join(installed, "package.json"))
  check(installedPkg.name === DEP_NAME, "the package name matches the dependency key", installedPkg.name)
  check(typeof installedPkg.magpie?.icon === "string", "the plugin card has an icon")
}
check(row !== undefined, "magpie loaded the plugin", row ? JSON.stringify(row).slice(0, 120) : "no row")

// The provider, and its models.
const providers = await (await fetch(`${GATEWAY}/v1/models`)).json().catch(() => undefined)
const models = Array.isArray(providers?.data) ? providers.data.filter((model) => String(model.id).startsWith("omnirush/")) : []
check(models.length > 0, "the gateway lists omnirush models", `${models.length}: ${models.slice(0, 4).map((m) => m.id).join(", ")}`)

const quotas = await (await fetch(`${GATEWAY}/v1/magpie/quotas`)).json().catch(() => undefined)
const card = Array.isArray(quotas?.data) ? quotas.data.find((entry) => entry.provider === "omnirush") : undefined
check(card !== undefined, "an OmniRush quota card exists", card ? JSON.stringify(card).slice(0, 200) : "none (expected until sign-in)")

console.log(`\n${pass} pass / ${fail} fail`)
process.exitCode = fail === 0 ? 0 : 1
