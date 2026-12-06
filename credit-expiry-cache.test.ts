import assert from "node:assert/strict"
import { test } from "node:test"
import type { Plugin } from "@opencode/plugin"
import { creditExpiryCache } from "./credit-expiry-cache"

test("refreshes details lazily after count, workspace or expiry changes and retries failed reads", async ({ mock }) => {
  const values = new Map<string, unknown>()
  const cache = creditExpiryCache({
    get: async key => values.get(key), set: async (key, value) => { values.set(key, value) },
    remove: async key => { values.delete(key) },
  } as Plugin.Context["storage"])
  let now = 1000
  mock.method(Date, "now", () => now)
  let calls = 0
  let fails = false
  let credits = [{ id: "one", status: "available", expires_at: null as string | null }]
  mock.method(globalThis, "fetch", async () => {
    calls++
    return fails ? new Response(null, { status: 503 }) : Response.json({ credits })
  })
  const read = (count: number, open = true, workspace = "first") =>
    cache.read("account", workspace, count, open, { access: "test", accountID: workspace })
  assert.deepEqual(await Promise.all([read(1), read(1)]), [null, null])
  assert.equal(calls, 1)
  now += 3_600_000
  await read(1)
  await read(2, false)
  assert.equal(calls, 1)
  const expiry = now + 1000
  credits.push({ id: "two", status: "available", expires_at: new Date(expiry).toISOString() })
  assert.equal(await read(2), expiry)
  now = expiry
  credits = [credits[0], { ...credits[0], id: "replacement" }]
  fails = true
  await assert.rejects(read(2))
  fails = false
  assert.equal(await read(2), null)
  assert.equal(calls, 4)
  await read(2, true, "other")
  assert.equal(calls, 5)
  await read(0, true, "other")
  assert.equal(calls, 5)
  assert.equal(values.size, 0)
})
