// The delivery gate. Run before every push and after every install.
//
//   node probe/verify.mjs            # sources + tests
//   node probe/verify.mjs --host     # plus the installed plugin and gateway
//
// Why the host half is separate: it reads the *installed* copy under
// ~/.config/magpie, so it answers "did the thing I shipped actually run here"
// rather than "do my sources look right".

import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import { fileURLToPath } from "node:url"
import { execFileSync } from "node:child_process"

// fileURLToPath, not `new URL().pathname`: this tree's path has Chinese
// characters, and pathname hands those back percent-encoded — every read then
// fails with ENOENT on a path that looks nothing like the real one.
const PROJECT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..")
const CFG = path.join(os.homedir(), ".config", "magpie")
const INSTALLED = path.join(CFG, "plugins", "node_modules", "magpie-omnirush")
const GATEWAY = "http://127.0.0.1:3425"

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

console.log(`\n[1] sources parse`)
for (const file of ["index.mjs", "lib/omnirush.mjs", "lib/errors.mjs", "lib/chat.mjs", "probe/probe-live.mjs", "probe/install.mjs", "probe/sign-in.mjs", "probe/verify.mjs"]) {
  try {
    execFileSync(process.execPath, ["--check", path.join(PROJECT, file)], { stdio: "pipe" })
    check(true, file)
  } catch (error) {
    check(false, file, String(error.stderr ?? error).slice(0, 200))
  }
}

console.log(`\n[2] package metadata`)
{
  const pkg = JSON.parse(fs.readFileSync(path.join(PROJECT, "package.json"), "utf8"))
  check(pkg.name === "magpie-omnirush", "name is the dependency key", pkg.name)
  check(/^\d+\.\d+\.\d+$/.test(pkg.version), "version is semver", pkg.version)
  check(pkg.type === "module", "the package is ESM")
  check(pkg.main === "./index.mjs", "main points at the entry", pkg.main)
  check(pkg.exports?.["."] === "./index.mjs", "exports['.'] points at the entry")
  check(Array.isArray(pkg.files) && pkg.files.includes("lib/"), "files ships lib/", (pkg.files ?? []).join(","))
  check(typeof pkg.magpie?.icon === "string" && pkg.magpie.icon.startsWith("data:image/"), "magpie.icon is a data URI (the plugin card reads this one)")
  check(pkg.magpie.icon.length <= 3 << 19, "the icon is under magpie's 1.5 MB cap", `${pkg.magpie.icon.length} B`)
  check(Number.isInteger(pkg.magpie?.maxConcurrency), "magpie.maxConcurrency is set", String(pkg.magpie?.maxConcurrency))
  check(typeof pkg.repository?.url === "string" && pkg.repository.url.includes("magpie-omnirush"), "repository points at the source", pkg.repository?.url)
  const keywords = pkg.keywords ?? []
  check(keywords.includes("magpie") && keywords.includes("opencode"), "keywords carry magpie + opencode", keywords.join(","))
}

console.log(`\n[3] the entry exports what magpie looks for`)
{
  const mod = await import(`file:///${path.join(PROJECT, "index.mjs").replaceAll("\\", "/")}`)
  check(typeof mod.default === "object" && mod.default !== null, "a default export exists")
  check(mod.default?.id === "omnirush", "default.id names the provider", String(mod.default?.id))
  check(typeof mod.default?.server === "function", "default.server is the plugin factory")
  const plugin = await mod.default.server({ client: {} })
  for (const hook of ["config", "auth", "provider"]) {
    check(plugin[hook] !== undefined, `hook ${hook} is present`)
  }
  check(typeof plugin.auth?.loader === "function", "auth.loader is present")
  check(typeof plugin.auth?.refresh === "function", "auth.refresh is present")
  check(typeof plugin.auth?.usage === "function", "auth.usage is present")
  check(typeof plugin.provider?.models === "function", "provider.models is present")
  check(plugin.auth?.provider === "omnirush", "auth.provider matches the id", String(plugin.auth?.provider))
  check(typeof plugin.auth?.icon === "string", "auth.icon is set (the provider card reads this one)")
  const cfg = {}
  await plugin.config(cfg)
  check(Object.keys(cfg.provider ?? {}).includes("omnirush"), "config registers the provider")
  check(Object.keys(cfg.provider?.omnirush?.models ?? {}).length > 0, "config.models is non-empty before sign-in")
  // The two spellings, in the two places (HOOKS 十一之三).
  const staticModel = Object.values(cfg.provider.omnirush.models)[0]
  check(staticModel.tool_call === true, "config models use tool_call (underscored)")
  check(staticModel.toolcall === undefined, "config models do not use the provider.models spelling")
}

console.log(`\n[4] unit tests`)
{
  const out = execFileSync(process.execPath, ["--test", "test/wire.test.mjs", "test/plugin.test.mjs"], {
    cwd: PROJECT,
    encoding: "utf8",
    stdio: "pipe",
  })
  const totals = out.match(/ℹ pass (\d+)[\s\S]*?ℹ fail (\d+)/)
  if (totals) {
    const [, p, f] = totals
    check(Number(f) === 0, `node --test: ${p} pass / ${f} fail`)
  } else {
    check(false, "node --test produced no summary", out.slice(-300))
  }
}

if (process.argv.includes("--host")) {
  console.log(`\n[5] the installed copy`)
  check(fs.existsSync(INSTALLED), "the package is installed", INSTALLED)
  if (fs.existsSync(INSTALLED)) {
    // The deployed copy must be the one in this tree — a stale install is the
    // classic "I fixed it but nothing changed".
    for (const file of ["index.mjs", "lib/omnirush.mjs", "lib/errors.mjs", "lib/chat.mjs", "package.json"]) {
      const mine = fs.readFileSync(path.join(PROJECT, file))
      const theirs = path.join(INSTALLED, file)
      const same = fs.existsSync(theirs) && fs.readFileSync(theirs).equals(mine)
      check(same, `${file} matches the source tree`)
    }
  }

  console.log(`\n[6] the running gateway`)
  let version
  try {
    const status = await (await fetch(`${GATEWAY}/`)).json()
    version = status.version
  } catch {}
  check(version !== undefined, "the gateway answers", version ? `magpie ${version}` : "unreachable")
  if (version !== undefined) {
    const catalog = await (await fetch(`${GATEWAY}/v1/models`)).json().catch(() => undefined)
    const models = (catalog?.data ?? []).filter((model) => String(model.id).startsWith("omnirush/"))
    check(models.length > 0, "omnirush models are served", `${models.length}: ${models.map((m) => m.id.split("/")[1]).join(", ")}`)
    const quotas = await (await fetch(`${GATEWAY}/v1/magpie/quotas`)).json().catch(() => undefined)
    const card = (quotas?.data ?? []).find((entry) => entry.provider === "omnirush")
    check(card !== undefined, "an OmniRush quota card exists", card ? `${card.user} · ${card.windows.length} windows` : "none")
    if (card) {
      const routable = (card.windows ?? []).filter((window) => window.aside !== true && window.text !== true && window.used !== undefined)
      check(routable.length > 0, "at least one window routes", routable.map((w) => w.name).join(","))
      const isoOk = (card.windows ?? []).every((window) => window.resetsAt === undefined || !Number.isNaN(Date.parse(window.resetsAt)))
      check(isoOk, "every resetsAt parses as a time")
      const pot = (card.windows ?? []).find((window) => window.name === "奖励池")
      check(pot === undefined || pot.text === true, "the bonus pot is a text window, not a fake percentage")
    }
  }
}

console.log(`\n${pass} pass / ${fail} fail`)
process.exitCode = fail === 0 ? 0 : 1
