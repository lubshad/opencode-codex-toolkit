import assert from "node:assert/strict"
import { test } from "node:test"
import type { Plugin } from "@opencode/plugin"
import { decryptTransfer } from "./account-transfer"
import { generateImage } from "./legacy-codex"
import { setupQuotaStatus } from "./quota-status"
import type { QuotaStatus } from "./quota-rpc"

test("one browser credential serves quota, transfers, credit resets and images without a profile", async () => {
  const credentials = [
    { id: "browser", type: "credential", method: "oauth", label: "Browser" },
    { id: "old", type: "credential", method: "oauth", label: "Old" },
  ]
  const login = { access: "test-access", accountID: "workspace" }
  const value = { type: "oauth", access: login.access, refresh: "test-refresh", expires: 100, methodID: "chatgpt-browser",
    metadata: { accountID: login.accountID } }
  let oldEmail = "different@example.test"
  let handlers!: {
    status(input: object): Promise<QuotaStatus>
    redeem(input: object): Promise<{ outcome: string }>
    exportAccount(input: object, ctx: object): Promise<{ bundle: string }>
  }
  let credits = false
  let images = 0
  let redemptions = 0
  const original = globalThis.fetch
  globalThis.fetch = (async (url: string, init: RequestInit) => {
    const headers = new Headers(init.headers)
    assert.equal(headers.get("authorization"), "Bearer test-access")
    assert.equal(headers.get("chatgpt-account-id"), "workspace")
    assert.equal(init.redirect, "error")
    const path = new URL(url).pathname
    if (path.endsWith("/usage")) return Response.json({ account_id: "workspace", email: "owner@example.test", plan_type: "plus",
      rate_limit: { allowed: true, limit_reached: false, primary_window: { limit_window_seconds: 18000, used_percent: 10 } },
      credits: { has_credits: credits, unlimited: false }, spend_control: { reached: false },
      rate_limit_reset_credits: { available_count: 1 } })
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
    await setupQuotaStatus({
      integration: { get: async () => ({ data: { connections: credentials } }), connection: {
        active: async () => credentials[0], resolve: async (account: { id: string }) => account.id === "browser" ? value :
          { ...value, methodID: "chatgpt-token-sharing", metadata: { email: oldEmail } },
      } },
      storage: { get: async () => undefined, remove: async () => {} },
      rpc: { register: (_contract: unknown, methods: typeof handlers) => { handlers = methods } },
    } as unknown as Plugin.Context)
    const [ready, old] = (await handlers.status({})).accounts
    assert.equal(ready.state, "ready")
    assert.equal(ready.summary, "owner@example.test · plus")
    assert.match(ready.description, /workspace/)
    assert.equal(ready.windows[0].remaining, 90)
    assert.equal(old.state, "reconnect")
    assert.equal(old.replacementID, undefined)
    oldEmail = "owner@example.test"
    assert.equal((await handlers.status({})).accounts[1].replacementID, "browser")
    const { bundle } = await handlers.exportAccount({ id: "browser", passphrase: "test-pass" }, {})
    const backup = await decryptTransfer(bundle, "test-pass")
    assert.deepEqual(backup.credential, value)
    assert.ok(!("codex" in backup))
    const redemption = { id: "browser", identity: ready.identity, idempotencyKey: "retry-key" }
    await assert.rejects(handlers.redeem({ ...redemption, identity: oldEmail }))
    assert.equal((await handlers.redeem(redemption)).outcome, "alreadyRedeemed")
    assert.equal(redemptions, 1)
    const edit = () => generateImage(login, "edit", [{ url: "data:image/png;base64,test" }], new AbortController().signal)
    assert.equal((await edit()).toString(), "test")
    credits = true
    await assert.rejects(edit(), /without credit spending/)
    assert.equal(images, 1)
  } finally { globalThis.fetch = original }
})
