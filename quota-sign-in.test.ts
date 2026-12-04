import assert from "node:assert/strict"
import { mkdtemp, rm, stat, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { test } from "node:test"
import type { QuotaAccount, QuotaStatus, SignInMethod, SignInPrompt } from "./quota-rpc"

test("links a profile, exports an encrypted backup, and requires confirmation again on restore", async () => {
  const home = await mkdtemp(join(tmpdir(), "codex-toolkit-test-"))
  const originalHome = process.env.HOME
  const originalPath = process.env.PATH
  const browserPid = join(home, "browser.pid")
  process.env.HOME = home
  process.env.PATH = `${home}:${originalPath}`
  try {
    await writeFile(join(home, "codex"), `#!/usr/bin/env node
if (process.argv[2] === "--version") {
  console.log("codex test")
  process.exit(0)
}
const { createInterface } = require("node:readline")
const fs = require("node:fs")
const reply = (message) => console.log(JSON.stringify(message))
createInterface({ input: process.stdin }).on("line", line => {
  const { id, method, params } = JSON.parse(line)
  if (method === "initialize") reply({ id, result: {} })
  if (method === "account/login/start" && params.type === "chatgpt") {
    fs.writeFileSync(${JSON.stringify(browserPid)}, String(process.pid))
    reply({ id, result: { loginId: "browser", authUrl: "https://auth.openai.com/browser" } })
  }
  if (method === "account/login/start" && params.type === "chatgptDeviceCode") {
    try {
      process.kill(Number(fs.readFileSync(${JSON.stringify(browserPid)}, "utf8")), 0)
      throw new Error("The browser sign-in was still running")
    } catch (error) {
      if (error.code !== "ESRCH") throw error
    }
    fs.writeFileSync("auth.json", JSON.stringify({
      auth_mode: "chatgpt", tokens: { id_token: "test-id-token", access_token: "test-codex-access", refresh_token: "test-codex-refresh" },
    }))
    reply({ id, result: { loginId: "device", verificationUrl: "https://auth.openai.com/codex/device", userCode: "TEST-CODE" } })
    reply({ method: "account/login/completed", params: { loginId: "device", success: true } })
  }
  if (method === "account/read") reply({ id, result: fs.existsSync("auth.json")
    ? { account: { type: "chatgpt", email: "test@example.com", workspaceName: "Test" } }
    : {} })
  if (method === "account/rateLimits/read") reply({ id, result: {
    rateLimits: { primary: { windowDurationMins: 10080, usedPercent: 10, resetsAt: Math.floor(Date.now() / 1000) + 3600 } },
  } })
})
`, { mode: 0o700 })

    const { cachedQuotaWindows, setupQuotaStatus } = await import("./quota-status")
    const { profileName, profilesDirectory } = await import("./profile-cleanup")
    assert.equal(profilesDirectory, join(home, ".local/share/opencode-codex-toolkit/profiles"))
    const storage = new Map<string, string>()
    const id = "test"
    const account = { id, label: "Test", type: "credential", method: "oauth" }
    const accounts: (typeof account)[] = []
    let active = account
    const value = { type: "oauth", methodID: "chatgpt-token-sharing", access: "test-openai-access", refresh: "test-openai-refresh", expires: 0 }
    const credentials = new Map([[id, value]])
    let handlers!: {
      accounts(input: object): Promise<QuotaAccount[]>
      status(input: object): Promise<QuotaStatus>
      switchAccount(input: { id: string }): Promise<object>
      connect(input: { id: string; method?: SignInMethod }): Promise<SignInPrompt>
      confirm(input: { id: string; identity: string }): Promise<object>
      exportAccount(input: { id: string; passphrase: string }): Promise<{ bundle: string }>
      restoreProfile(input: { id: string; passphrase: string; bundle: string }): Promise<{ restored: boolean }>
    }
    const ctx = {
      integration: {
        get: async () => ({ data: { connections: accounts } }),
        connection: { active: async () => active, resolve: async (saved: typeof account) => credentials.get(saved.id) },
      },
      credential: { activate: async ({ credentialID }: { credentialID: string }) => { active = accounts.find(a => a.id === credentialID)! } },
      storage: { get: async (key: string) => storage.get(key), set: async (key: string, value: string) => { storage.set(key, value) } },
      rpc: { register: async (_contract: unknown, registered: Omit<typeof handlers, "exportAccount"> & {
        exportAccount(input: { id: string; passphrase: string }, context: { error(type: string, message: string, data: object): Error }): Promise<{ bundle: string } | Error>
      }) => {
        handlers = {
          ...registered,
          async exportAccount(input) {
            const result = await registered.exportAccount(input, {
              error: (type, message, data) => Object.assign(new Error(message), { type, data }),
            })
            if (result instanceof Error) throw result
            return result
          },
        }
      } },
    } as unknown as Parameters<typeof setupQuotaStatus>[0]
    await setupQuotaStatus(ctx)

    process.env.PATH = join(home, "missing-bin")
    assert.deepEqual(await handlers.status({}), { codexAvailable: false, accounts: [] })
    accounts.push(account)
    const missing = await handlers.status({})
    assert.equal(missing.codexAvailable, false)
    assert.equal(missing.accounts[0]?.state, "unavailable")
    assert.equal(missing.accounts[0]?.active, true)
    process.env.PATH = `${home}:${originalPath}`
    const installed = await handlers.status({})
    assert.equal(installed.codexAvailable, true)
    assert.equal(installed.accounts[0]?.state, "connect")

    const browser = { method: "browser", url: "https://auth.openai.com/browser" }
    assert.deepEqual(await handlers.connect({ id }), browser)
    assert.deepEqual(await handlers.connect({ id, method: "browser" }), browser)
    assert.equal((await handlers.accounts({}))[0].state, "authorizing")
    assert.deepEqual(await handlers.connect({ id, method: "device" }), {
      method: "device", url: "https://auth.openai.com/codex/device", code: "TEST-CODE",
    })
    const completed = await (async () => {
      for (let count = 0; count < 100; count++) {
        const [row] = await handlers.accounts({})
        if (row.state !== "authorizing") return row
        await new Promise(resolve => setTimeout(resolve, 10))
      }
      throw new Error("Sign-in did not finish")
    })()
    assert.equal(completed.state, "confirm")
    assert.equal(completed.description, "test@example.com · Test")
    assert.deepEqual(await cachedQuotaWindows(ctx, id, Date.now()), [])
    await handlers.confirm({ id, identity: completed.identity })
    assert.equal((await handlers.accounts({}))[0].state, "linked")

    await assert.rejects(handlers.exportAccount({ id, passphrase: "12345" }), { type: "export_failed", data: { reason: "backup" } })
    const passphrase = "123456"
    credentials.set(id, { ...value, methodID: "unsupported-oauth-method" })
    await assert.rejects(handlers.exportAccount({ id, passphrase }), { type: "export_failed", data: { reason: "credential" } })
    account.label = "Renamed before export"
    const { decryptTransfer } = await import("./account-transfer")
    for (const methodID of ["chatgpt-browser", "chatgpt-headless", "chatgpt-token-sharing"]) {
      credentials.set(id, { ...value, methodID })
      const { bundle } = await handlers.exportAccount({ id, passphrase })
      const backup = await decryptTransfer(bundle, passphrase)
      assert.equal(backup.label, "Renamed before export")
      assert.equal(backup.credential.methodID, methodID)
    }
    const { bundle } = await handlers.exportAccount({ id, passphrase })
    assert.ok(!bundle.includes("test-openai-access") && !bundle.includes("test-codex-access"))
    assert.deepEqual(await handlers.restoreProfile({ id, passphrase, bundle }), { restored: false })

    const destination = "destination"
    accounts.push({ ...account, id: destination })
    await handlers.switchAccount({ id: destination })
    await assert.rejects(handlers.switchAccount({ id: "unknown" }))
    const switched = await handlers.accounts({})
    assert.equal(switched.find(row => row.active)?.id, destination)
    assert.equal(switched.find(row => row.active)?.state, "connect")
    const restore = { id: destination, passphrase, bundle }
    credentials.set(destination, { ...value, refresh: "different-account" })
    assert.deepEqual(await handlers.restoreProfile(restore), { restored: false })
    credentials.set(destination, value)
    assert.deepEqual(await handlers.restoreProfile({ ...restore, passphrase: "the wrong passphrase" }), { restored: false })
    const tamperAt = Math.floor(bundle.length / 2)
    const tampered = bundle.slice(0, tamperAt) + (bundle[tamperAt] === "A" ? "B" : "A") + bundle.slice(tamperAt + 1)
    assert.deepEqual(await handlers.restoreProfile({ ...restore, bundle: tampered }), { restored: false })
    assert.equal(storage.get(`profile/${destination}`), undefined)
    assert.deepEqual(await handlers.restoreProfile(restore), { restored: true })
    assert.deepEqual(await handlers.restoreProfile(restore), { restored: false })
    assert.equal((await handlers.accounts({})).find(row => row.id === destination)?.state, "confirm")
    const auth = await stat(join(profilesDirectory, profileName(destination), "auth.json"))
    if (process.platform !== "win32") assert.equal(auth.mode & 0o777, 0o600)
    await handlers.confirm({ id: destination, identity: completed.identity })
    assert.equal((await handlers.accounts({})).find(row => row.id === destination)?.state, "linked")

    const now = Date.now
    const initial = await handlers.status({})
    const cached = initial.accounts.find(row => row.id === destination)!
    assert.equal(cached.windows.length, 1)
    assert.deepEqual(await cachedQuotaWindows(ctx, destination, now() + 300_000), cached.windows)
    assert.deepEqual(await cachedQuotaWindows(ctx, destination, now() + 3_600_000), [])
    try {
      Date.now = () => now() + 60_000
      assert.deepEqual((await handlers.status({ activeOnly: true })).accounts, [cached])

      Date.now = () => now() + 300_000
      const refreshed = (await handlers.status({ activeOnly: true })).accounts
      assert.deepEqual(refreshed.map(row => row.id), [destination])
      assert.ok(refreshed[0].windows[0].observed > cached.windows[0].observed)
    } finally {
      Date.now = now
    }
  } finally {
    if (originalHome === undefined) delete process.env.HOME
    else process.env.HOME = originalHome
    if (originalPath === undefined) delete process.env.PATH
    else process.env.PATH = originalPath
    await rm(home, { force: true, recursive: true })
  }
})
