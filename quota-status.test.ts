import assert from "node:assert/strict"
import { test } from "node:test"
import { quotaReadings } from "./quota-readings"

test("refresh events share pending reads and use adaptive expiry after completion", async ({ mock }) => {
  let now = 0
  const { read: reading, refreshAfterMs } = quotaReadings()
  mock.method(Date, "now", () => now)
  let calls = 0
  let respond!: (value: Response) => void
  mock.method(globalThis, "fetch", () => {
    calls++
    return new Promise<Response>(resolve => { respond = resolve })
  })
  const login = { accountID: "fixture", access: "fixture" }
  for (const [used, ttl] of [[null, 60], [74.99, 60], [75, 30], [89.99, 30], [90, 15], [98.99, 15], [99, 5], [100, 5]] as const) {
    const id = `window-${used}`
    const payload = () => Response.json({ email: "test@example.org", account_id: login.accountID, rate_limit: {
      primary_window: { limit_window_seconds: 300, used_percent: used === null ? null : 5 },
      secondary_window: { limit_window_seconds: 600, used_percent: used },
    } })
    const before = calls
    const pending = reading(id, login)
    now += 65_000
    assert.equal(reading(id, login), pending)
    respond(payload())
    await pending
    now += ttl * 1000 - 1
    assert.equal(refreshAfterMs(id), 1)
    assert.equal(reading(id, login), pending)
    now++
    assert.equal(calls, before + 1)
    const refresh = reading(id, login)
    assert.equal(calls, before + 2)
    respond(payload())
    await refresh
  }
})

test("healthy backups use a 15-minute deadline, expected resets shorten it, manual reads coalesce", async ({ mock }) => {
  let now = 1_800_000_000_000
  mock.method(Date, "now", () => now)
  let calls = 0
  let reset = now + 3600_000
  mock.method(globalThis, "fetch", async () => {
    calls++
    return Response.json({ email: "user@example.org", account_id: "team", rate_limit: {
      allowed: true, limit_reached: false,
      primary_window: { limit_window_seconds: 18000, used_percent: calls === 1 ? 70 : 0, reset_at: reset / 1000 },
    } })
  })
  const cache = quotaReadings()
  const login = { accountID: "team", access: "fixture" }
  await cache.read("backup", login, "inactive")
  now += 899_999
  await cache.read("backup", login, "inactive")
  assert.equal(calls, 1)
  now++
  reset = now + 12_000
  assert.equal((await cache.read("backup", login, "inactive")).windows[0].remaining, 100)
  assert.equal(cache.refreshAfterMs("backup", "inactive"), 12_000)
  now = reset
  reset += 3600_000
  await cache.read("backup", login, "inactive")
  assert.equal(calls, 3)
  await Promise.all([cache.read("backup", login, "manual"), cache.read("backup", login, "manual")])
  assert.equal(calls, 4)
  await cache.read("backup", login)
  assert.equal(calls, 4)
})
