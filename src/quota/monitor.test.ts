import assert from "node:assert/strict"
import { test } from "node:test"
import type { Plugin } from "@opencode/plugin"
import type { SessionHooks } from "@opencode/plugin/promise/session"
import { accountReadings, tokenFingerprint } from "../accounts/readings"
import { setupQuotaMonitor } from "./monitor"
import { setupQuotaStatus } from "./status"
import type { QuotaStatus } from "./rpc"

test("primary activity, both clients and rotation share healthy backup readings through reset and failure", async ({ mock }) => {
  let now = 1_800_000_000_000
  mock.method(Date, "now", () => now)
  const calls: string[] = []
  let used = 70
  let offline = false
  let reset = now + 3600_000
  mock.method(globalThis, "fetch", async (url: string, init: RequestInit) => {
    const id = new Headers(init.headers).get("chatgpt-account-id")!
    calls.push(id)
    assert.ok(url.endsWith("/wham/usage"))
    if (offline && id === "backup") throw Error("temporary outage")
    return Response.json({ email: `${id}@example.org`, account_id: id, rate_limit: {
      allowed: true, limit_reached: false,
      primary_window: { limit_window_seconds: 18000, used_percent: id === "backup" ? used : 15, reset_at: reset / 1000 },
    } })
  })
  const store = new Map()
  const credentials = ["active", "backup"].map(id => ({ type: "credential", method: "oauth", id, label: id }))
  let primary!: (event: SessionHooks["model.request"]) => Promise<void>
  let status!: (options: object) => Promise<QuotaStatus>
  const ctx = {
    storage: {
      get: async (key: string) => store.get(key),
      set: async (key: string, value: unknown) => store.set(key, value),
      remove: async (key: string) => store.delete(key),
    },
    integration: { get: async () => ({ data: { connections: credentials } }), connection: {
      active: async () => credentials[0],
      resolve: async ({ id }: { id: string }) => ({
        type: "oauth", methodID: "chatgpt-browser", access: "fixture", metadata: { accountID: id },
      }),
    } },
    session: { hook: (name: string, callback: typeof primary) => {
      assert.equal(name, "model.request")
      primary = callback
    } },
    rpc: { register: (_definition: unknown, handlers: { status: typeof status }) => { status = handlers.status } },
  } as unknown as Plugin.Context
  const readings = accountReadings(ctx.storage)
  const stop = await setupQuotaMonitor(ctx, readings)
  const dispose = await setupQuotaStatus(ctx, readings)
  async function activity(kind = "primary") {
    await primary({ kind } as SessionHooks["model.request"])
    await stop.idle()
  }
  const login = async () => ({ accountID: "backup", access: "fixture" })
  const background = () => status({ background: true })
  const cold = await status({ cached: true })
  assert.ok(cold.accounts.every(row => row.state === "unavailable" && !Object.hasOwn(row, "observed")))
  await activity("title")
  assert.deepEqual(calls, [])
  await Promise.all([activity(), background(), background()])
  assert.deepEqual(calls.sort(), ["active", "backup"])
  now += 60_000
  used = 0
  await activity()
  assert.equal(calls.length, 3)
  assert.equal((await background()).accounts[1].windows[0].remaining, 30)
  now += 840_000
  const beforeEvent = calls.length
  assert.equal((await status({ cached: true })).accounts[1].stale, true)
  assert.equal(calls.length, beforeEvent, "event delivery must not start another provider fetch")
  reset = now + 20_000
  assert.equal((await readings.rotation("backup", now, login)).windows[0].remaining, 100)
  assert.equal((await background()).refreshAfterMs, 20_000)
  assert.equal(calls.filter(id => id === "backup").length, 2)
  now = reset
  reset += 18000_000
  used = 40
  await activity()
  assert.equal((await background()).accounts[1].windows[0].remaining, 60)
  const lastGood = now
  now++
  offline = true
  const [a, b] = await Promise.all([status({ manual: true }), status({ manual: true })])
  assert.equal(a.accounts[1].state, "unavailable")
  assert.equal(b.accounts[1].observed, lastGood)
  assert.equal(a.accounts[0].state, "ready")
  assert.equal((await readings.rotation("backup", now, login)).unavailable, true)
  assert.equal(calls.filter(id => id === "backup").length, 4)
  offline = false
  assert.equal((await status({ manual: true })).accounts[1].state, "ready")
  assert.equal(calls.filter(id => id === "backup").length, 5)
  readings.rejectLogin("backup", tokenFingerprint("fixture"))
  const rejected = await status({ cached: true })
  assert.equal(rejected.accounts[1].state, "reconnect")
  assert.equal(rejected.accounts[0].state, "ready")
  assert.equal((await readings.rotation("backup", now, login)).unavailable, true)
  assert.equal(calls.filter(id => id === "backup").length, 5)
  const refreshed = async () => ({ accountID: "backup", access: "new" })
  assert.equal((await readings.rotation("backup", now, refreshed)).unavailable, false)
  assert.equal(calls.filter(id => id === "backup").length, 6)
  stop()
  dispose()
  const count = calls.length
  now += 3600_000
  await activity()
  assert.equal(calls.length, count)
})
