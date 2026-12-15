import assert from "node:assert/strict"
import { test } from "node:test"
import type { Plugin } from "@opencode/plugin"
import { generateImage } from "./legacy-codex"
import { setupQuotaStatus } from "./quota-status"
import type { QuotaStatus, ReconnectPlan } from "./quota-rpc"

test("Team sign-ins show the name of their verified workspace and fall back without losing quota", async () => {
  const workspaceIDs = ["studio", "agency", "missing", "unavailable"]
  const credentials = workspaceIDs.map(id => ({ id, type: "credential", method: "oauth", label: id }))
  let status!: (input: object) => Promise<QuotaStatus>
  await setupQuotaStatus({
    integration: { get: async () => ({ data: { connections: credentials } }), connection: {
      active: async () => credentials[0], resolve: async (account: { id: string }) => ({
        type: "oauth", access: "test-access", methodID: "chatgpt-browser", metadata: { accountID: account.id },
      }),
    } },
    storage: {},
    rpc: { register: (_contract: unknown, methods: { status: typeof status }) => { status = methods.status } },
  } as unknown as Plugin.Context)
  const original = globalThis.fetch
  const checks: string[] = []
  globalThis.fetch = (async (url: string, init: RequestInit) => {
    const id = new Headers(init.headers).get("chatgpt-account-id")!
    switch (new URL(url).pathname) {
      case "/backend-api/wham/usage":
        return Response.json({ account_id: id, email: "owner@example.test", plan_type: "team", rate_limit: {
          primary_window: { limit_window_seconds: 18_000, used_percent: 10 },
        } })
      case "/backend-api/wham/accounts/check":
        checks.push(id)
        if (id === "unavailable") return new Response(null, { status: 403 })
        return Response.json({
          accounts: [{ id: "agency", name: "Agency" }, { id: "studio", name: " Studio " }],
          default_account_id: "agency",
        })
      default:
        throw new Error(`Unexpected URL: ${url}`)
    }
  }) as typeof fetch
  try {
    const { accounts } = await status({})
    assert.deepEqual(accounts.map(account => account.summary), [
      "owner@example.test · Studio", "owner@example.test · Agency",
      "owner@example.test · team", "owner@example.test · team",
    ])
    assert.equal(Object.hasOwn(accounts[2], "workspaceName"), false)
    assert.equal(Object.hasOwn(accounts[3], "workspaceName"), false)
    for (const [index, account] of accounts.entries()) {
      assert.equal(account.state, "ready")
      assert.equal(account.plan, "team")
      assert.equal(account.identity, JSON.stringify(["owner@example.test", workspaceIDs[index]]))
      assert.equal(account.windows[0].remaining, 90)
    }
    assert.equal((await status({ activeOnly: true })).accounts[0].workspaceName, "Studio")
    await status({})
    assert.deepEqual(checks.sort(), [...workspaceIDs].sort())
  } finally { globalThis.fetch = original }
})

test("one browser credential serves quota, transfers, credit resets and images without a profile", async () => {
  const credentials = [
    { id: "browser", type: "credential", method: "oauth", label: "Browser" },
    { id: "old", type: "credential", method: "oauth", label: "Old" },
  ]
  const login = { access: "test-access", accountID: "workspace" }
  const value = { type: "oauth", access: login.access, refresh: "test-refresh", expires: 100, methodID: "chatgpt-browser",
    metadata: { accountID: login.accountID } }
  let expired = false
  let oldEmail = "different@example.test"
  let oldRefresh = value.refresh
  let handlers!: {
    status(input: object): Promise<QuotaStatus>
    reconnectPlan(input: object): Promise<ReconnectPlan>
    redeem(input: object): Promise<{ outcome: string }>
    exportAccount(input: object, ctx: object): Promise<{ bundle: string }>
    exportAccounts(input: object, ctx: object): Promise<{ bundle: string }>
  }
  let credits = false
  let images = 0
  let redemptions = 0
  let detailReads = 0
  let usageReads = 0
  let holdUsage: (() => Promise<void>) | undefined
  const expiry = Date.now() + 86_400_000
  const original = globalThis.fetch
  globalThis.fetch = (async (url: string, init: RequestInit) => {
    const headers = new Headers(init.headers)
    assert.equal(headers.get("authorization"), "Bearer test-access")
    assert.equal(headers.get("chatgpt-account-id"), "workspace")
    assert.equal(init.redirect, "error")
    const path = new URL(url).pathname
    if (path.endsWith("/rate-limit-reset-credits")) {
      detailReads++
      return Response.json({ credits: [
        { id: "later", status: "available", expires_at: new Date(expiry + 1000).toISOString() },
        { status: "redeemed", expires_at: new Date(expiry - 1000).toISOString() },
        { id: "first", status: "available", expires_at: new Date(expiry).toISOString() },
        { id: "unlimited", status: "available", expires_at: null },
      ] })
    }
    if (path.endsWith("/usage")) {
      usageReads++
      const hold = holdUsage
      holdUsage = undefined
      await hold?.()
      return Response.json({ account_id: "workspace", email: "owner@example.test", plan_type: "plus",
      rate_limit: { allowed: true, limit_reached: false, primary_window: { limit_window_seconds: 18000, used_percent: 10 } },
      credits: { has_credits: credits, unlimited: false }, spend_control: { reached: false },
      rate_limit_reset_credits: { available_count: 3 } })
    }
    const body = JSON.parse(String(init.body))
    if (path.endsWith("/consume")) {
      ++redemptions
      assert.equal(body.redeem_request_id, "retry-key")
      return Response.json({ code: "already_redeemed" })
    }
    assert.equal(path, "/backend-api/codex/images/edits")
    assert.deepEqual(body.images, [{ image_url: "data:image/png;base64,test" }])
    ++images
    return Response.json({ data: [{ b64_json: "dGVzdA==" }] })
  }) as typeof fetch
  try {
    const store = new Map()
    const setup = () => setupQuotaStatus({
      integration: { get: async () => ({ data: { connections: credentials } }), connection: {
        active: async () => credentials[0], resolve: async (account: { id: string }) => account.id === "browser" ? (expired ? undefined : value) :
          { ...value, refresh: oldRefresh, methodID: "chatgpt-token-sharing", metadata: { email: oldEmail } },
      } },
      storage: { get: async (key: string) => store.get(key), set: async (key: string, value: unknown) => store.set(key, value),
        remove: async (key: string) => store.delete(key) },
      rpc: { register: (_contract: unknown, methods: typeof handlers) => { handlers = methods } },
    } as unknown as Plugin.Context)
    await setup()
    const [ready, old] = (await handlers.status({})).accounts
    assert.equal(ready.state, "ready")
    assert.equal(detailReads, 0)
    for (let i = 0; i < 2; i++)
      assert.equal((await handlers.status({ includeCreditExpiry: true })).accounts[0].creditExpiry, expiry)
    assert.equal(detailReads, 1)
    await setup()
    assert.equal((await handlers.status({ includeCreditExpiry: true })).accounts[0].creditExpiry, expiry)
    assert.equal(detailReads, 1)
    expired = true
    const unavailable = (await handlers.status({})).accounts[0]
    assert.equal(unavailable.state, "unavailable")
    assert.equal(unavailable.identity, ready.identity)
    expired = false
    assert.equal(ready.summary, "owner@example.test · plus")
    assert.match(ready.description, /workspace/)
    assert.equal(ready.windows[0].remaining, 90)
    assert.equal(old.state, "reconnect")
    assert.equal(old.exportable, true)
    assert.equal(old.replacementID, undefined)
    oldEmail = "owner@example.test"
    assert.equal((await handlers.status({})).accounts[1].replacementID, undefined)
    store.set("profile/old", JSON.stringify([oldEmail, "personal-workspace"]))
    assert.equal((await handlers.status({})).accounts[1].replacementID, undefined)
    const request = { id: old.id, identity: ready.identity, attemptLabel: ready.label }
    assert.equal((await handlers.reconnectPlan(request)).replace, false)
    store.set("profile/old", JSON.stringify([oldEmail, login.accountID]))
    assert.deepEqual(await handlers.reconnectPlan(request), { newID: ready.id, label: old.label, replace: true, activate: false })
    assert.equal((await handlers.reconnectPlan({ ...request, identity: "" })).replace, false)
    await assert.rejects(handlers.reconnectPlan({ ...request, attemptLabel: "missing" }), /Cannot identify/)
    assert.equal((await handlers.status({})).accounts[1].replacementID, "browser")
    const { bundle } = await handlers.exportAccount({ id: "old" }, {})
    assert.deepEqual(JSON.parse(bundle), [{ id: "old", label: "Old", integrationID: "openai", active: false,
      value: { ...value, methodID: "chatgpt-token-sharing", metadata: { email: oldEmail } } }])
    const batch = await handlers.exportAccounts({ ids: ["old", "browser"] }, {})
    assert.deepEqual(JSON.parse(batch.bundle).map(({ id, active }) => ({ id, active })), [
      { id: "old", active: false }, { id: "browser", active: true },
    ])
    oldRefresh = ""
    assert.equal((await handlers.status({})).accounts[1].exportable, false)
    const exportContext = { error(type: string, message: string, data: object) {
      assert.equal(type, "export_failed")
      assert.deepEqual(data, { reason: "credential" })
      throw new Error(message)
    } }
    await assert.rejects(handlers.exportAccount({ id: "old" }, exportContext), /could not export/)
    await assert.rejects(handlers.exportAccounts({ ids: ["browser", "old"] }, exportContext), /could not export/)
    oldRefresh = value.refresh
    const redemption = { id: "browser", identity: ready.identity, idempotencyKey: "retry-key" }
    await assert.rejects(handlers.redeem({ ...redemption, identity: oldEmail }))
    const afterRejected = usageReads
    await handlers.status({})
    assert.equal(usageReads, afterRejected + 1)
    assert.equal((await handlers.redeem(redemption)).outcome, "alreadyRedeemed")
    assert.equal(redemptions, 1)
    assert.equal(store.has("credit-expiry/browser"), false)
    const readStarted = Promise.withResolvers<void>()
    const resumeRead = Promise.withResolvers<void>()
    holdUsage = () => { readStarted.resolve(); return resumeRead.promise }
    const beforeReset = handlers.status({ includeCreditExpiry: true })
    await readStarted.promise
    const concurrentReset = handlers.redeem(redemption)
    try {
      await new Promise<void>(resolve => setImmediate(resolve))
      assert.equal(redemptions, 1, "redemption waits for the count and expiry read to finish together")
    } finally { resumeRead.resolve() }
    assert.equal((await beforeReset).accounts[0].creditExpiry, expiry)
    assert.equal((await concurrentReset).outcome, "alreadyRedeemed")
    assert.equal(store.has("credit-expiry/browser"), false, "the older status read cannot repopulate expiry after redemption")
    const edit = () => generateImage(login, "edit", [{ url: "data:image/png;base64,test" }], new AbortController().signal)
    assert.equal((await edit()).toString(), "test")
    credits = true
    await assert.rejects(edit(), /without credit spending/)
    assert.equal(images, 1)
  } finally { globalThis.fetch = original }
})
