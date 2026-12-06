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
