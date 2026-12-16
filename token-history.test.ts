import { test } from "node:test"
import assert from "node:assert/strict"
import type { Plugin } from "@opencode/plugin"
import { tokenHistoryCache } from "./token-history"
import { dayValue, formatTokens, monthView } from "./token-month"
import { readDailyUsage } from "./legacy-codex"

const login = { access: "fixture", accountID: "workspace" }

test("daily snapshots share concurrent opens, survive restarts, merge corrections and retain stale data on failure", async () => {
  const records = new Map()
  const storage = {
    get: (key: string) => records.get(key),
    set: (key: string, value: unknown) => records.set(key, value),
    remove: (key: string) => records.delete(key),
  } as unknown as Plugin.Context["storage"]
  let calls = 0
  async function fetchDays(): Promise<Record<string, number>> {
    calls++
    if (calls === 1) return { "2026-10-31": 1, "2026-11-01": 2 }
    if (calls === 2) return { "2026-11-01": 4, "2026-11-03": 3 }
    throw Error("unavailable")
  }
  const cache = tokenHistoryCache(storage, fetchDays)
  const open = () => cache.read("a", login, "2026-11-03")
  await Promise.all([open(), open()])
  const restarted = tokenHistoryCache(storage, fetchDays)
  await restarted.read("a", login, "2026-11-03")
  assert.equal(calls, 1)
  const fresh = await restarted.read("a", login, "2026-11-04")
  assert.deepEqual(fresh.days, { "2026-10-31": 1, "2026-11-01": 4, "2026-11-03": 3 })
  await restarted.read("a", login, "2026-11-05")
  const stale = await tokenHistoryCache(storage, fetchDays).read("a", login, "2026-11-05")
  assert.equal(calls, 3)
  assert.equal(stale.updated, "2026-11-04")
  assert.deepEqual(stale.days, fresh.days)
  assert.deepEqual((await restarted.read("a", { ...login, accountID: "other" }, "2026-11-05")).days, {})
  await restarted.remove("a")
  assert.equal(records.size, 0)
})

test("month totals align sparse dates, count reported zeros and navigate across years", () => {
  const history = { today: "2024-03-01", refreshAfterMs: 60000, accounts: [
    { id: "a", label: "Studio", stale: false, days: [
      { date: "2023-12-30", tokens: 90 }, { date: "2024-02-29", tokens: 8 }, { date: "2024-02-02", tokens: 0 }] },
    { id: "b", label: "Home", stale: true, days: [
      { date: "2024-02-01", tokens: 10 }, { date: "2024-02-29", tokens: 6 }] },
  ] }
  const view = monthView(history)
  assert.equal(view.title, "February 2024")
  assert.equal(view.previous, "2023-12")
  assert.equal(view.next, "2024-03")
  assert.equal(view.calendar.length, 29)
  assert.deepEqual(view.combined.slice(0, 3), [10, 0, null])
  assert.equal(view.total, 24)
  assert.equal(view.peakIndex, 28)
  assert.equal(view.peak, 14)
  assert.equal(view.average, "<0.001M")
  assert.equal(view.stale, true)
  assert.equal(monthView(history, view.previous).total, 90)
  assert.equal(monthView(history, view.next).reported, 0)
})

test("all analytics labels use millions or billions, including peak day and hover", () => {
  assert.equal(formatTokens(0), "0.0M")
  assert.equal(formatTokens(250_000), "0.25M")
  assert.equal(formatTokens(597_652_979), "597.7M")
  assert.equal(formatTokens(1_415_000_000), "1.4B")
  assert.equal(formatTokens(1_200_000_000_000), "1.2T")
  assert.equal(formatTokens(2_500_000_000_000_000), "2.5Q")
  const view = monthView({ today: "2026-12-15", refreshAfterMs: 1000, accounts: [
    { id: "a", label: "Test", stale: false, days: [{ date: "2026-12-12", tokens: 456904481 }] },
  ] })
  assert.equal(dayValue(view, view.peakIndex), "Dec 12 · 456.9M tokens")
  assert.equal(dayValue(view, 11, view.rows[0].values), "Dec 12 · 456.9M tokens")
})

test("profile request accepts daily records and rejects malformed or unavailable history", async ({ mock }) => {
  let buckets: unknown = [{ start_date: "2026-11-01", tokens: 29 }]
  mock.method(globalThis, "fetch", (url: string, init: RequestInit) => {
    assert.equal(url, "https://chatgpt.com/backend-api/wham/profiles/me")
    assert.equal(new Headers(init.headers).get("chatgpt-account-id"), "workspace")
    return Response.json({ stats: { daily_usage_buckets: buckets } })
  })
  assert.deepEqual(await readDailyUsage(login), { "2026-11-01": 29 })
  for (buckets of [null, [{ start_date: "2026-02-30", tokens: 2 }], [{ start_date: "2026-11-01", tokens: -1 }]]) {
    await assert.rejects(readDailyUsage(login))
  }
})
