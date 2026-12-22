import assert from "node:assert/strict"
import { test } from "node:test"
import type { Plugin } from "@opencode/plugin/tui"
import { accountDetails, actions, badge, footerBadge, summaryLines, filterAccounts, pickerQuota, usageSubtitle } from "./display"
import { accountActions } from "./actions"
import type { QuotaAccount } from "../quota/rpc"
import { quotaRefresh } from "../../rune/quota-refresh.js"

const weekly = { minutes: 10080, remaining: 0, reset: null, observed: 0, source: "Codex snapshot" as const }
const account: QuotaAccount = { id: "one", identity: "original", label: "Work", active: true,
  state: "ready", description: "Team", windows: [weekly], resetCredits: 1 }

test("quota colors agree across the footer, summary, picker and details at each boundary", () => {
  for (const [remaining, color] of [[0, "#ef6666"], [9, "#ef6666"], [10, "#e5ac45"],
    [24, "#e5ac45"], [25, "#6bd68b"], [100, "#6bd68b"], [null, undefined]] as const) {
    const row = { ...account, windows: [{ ...weekly, minutes: 300, remaining }, { ...weekly, remaining }] }
    const rows = [row, { ...row, id: "second", active: false }]
    assert.equal(footerBadge(rows).color, color)
    assert.equal(footerBadge([row]).color, color)
    assert.equal(summaryLines(rows, 56, 24)[2].at(-1)?.color, color)
    assert.equal(pickerQuota(row).shortColor, color)
    assert.equal(accountDetails(row).quota[1].color, color)
  }
})

test("summary progress tracks use the muted theme color", () => {
  const rows = [account, { ...account, id: "second", active: false }].map(row => ({
    ...row, windows: [{ ...weekly, minutes: 300, remaining: 50 }, { ...weekly, remaining: 50 }],
  }))
  for (const line of summaryLines(rows, 56, 24).slice(1, 3)) {
    assert.equal(line[1].text, "▀".repeat(6))
    assert.equal(line[2].text, "▀".repeat(6) + " ")
    assert.equal(line[2].muted, true)
  }
})

test("the footer and unfiltered picker count weekly blocks as zero usable 5h quota", () => {
  const rows = [[20, 52], [100, 84], [60, 64], [90, 0]].map(([five, week], i) => ({
    ...account, id: String(i), active: i === 0, windows: [
      { ...weekly, minutes: 300, remaining: five }, { ...weekly, remaining: week },
    ],
  }))
  assert.equal(footerBadge(rows).text, "Codex · 5h 45% · 3/4 ready")
  const lines = summaryLines(rows, 56, 24).map(line => line.map(p => p.text).join(""))
  assert.match(lines[0], /3\/4 ready · 1 exhausted/)
  assert.match(lines[1], /45% · 1.8 full quotas/)
  assert.match(lines[2], /50%/)
  assert.equal(summaryLines(rows, 40, 14).length, 1)
  assert.equal(summaryLines(rows, 40, 24).at(-1)?.[0].text, "Full 5h quotas: 1.8")
  assert.deepEqual(summaryLines([rows[0]], 56, 24), [])
  assert.equal(footerBadge([rows[0]]).text, "Codex · Work · 5h 20%")
  const partial = [rows[0], { ...rows[1], stale: true }, { ...rows[2], state: "unavailable" },
    { ...rows[3], windows: [] }]
  assert.equal(footerBadge(partial).text, "Codex · 5h 20% · 1/4 ready · Partial")
  assert.match(summaryLines(partial, 56, 24).at(-1)![0].text, /1 stale · 2 unavailable/)
  assert.equal(footerBadge(partial.slice(1)).text, "Codex · Unavailable · 0/3 ready · Partial")
})

test("next reset counts each account once in the earliest clock minute", () => {
  const rows = [180_000, 122_000, 121_000, 60_000].map((reset, i) => ({
    ...account, id: String(i), stale: i === 3, windows: [
      { ...weekly, minutes: 300, remaining: 30, reset }, { ...weekly, remaining: 40, reset },
    ],
  }))
  assert.match(usageSubtitle(rows, 0)!, / · 2 accounts$/)
})

test("quota badges choose a known short reading; an unavailable snapshot clears stale details", async () => {
  const hour = { ...weekly, minutes: 60, remaining: null }
  const five = { ...weekly, minutes: 300, remaining: 40 }
  for (const windows of [[hour, five], [five, hour]]) assert.equal(badge({ ...account, windows }), "Codex · Work · 5h 40%")
  let next: QuotaAccount = { ...account, summary: "Old summary", creditExpiry: 99 }
  const quotas = quotaRefresh(async () => ({ accounts: [next], codexAvailable: true }), () => {})
  await quotas.refresh()
  next = { ...account, summary: "Old summary" }
  assert.equal((await quotas.refresh({ activeOnly: true })).accounts?.[0].creditExpiry, 99)
  next = { ...account, state: "unavailable", description: "Could not verify usage", identity: "", resetCredits: null }
  const row = (await quotas.refresh({ activeOnly: true })).accounts![0]
  assert.equal(row.summary ?? row.description, "Could not verify usage")
  assert.equal(row.creditExpiry, undefined)
})

test("a menu refresh after an account action publishes new limits before an older expiry check finishes", async () => {
  const expiryStarted = Promise.withResolvers<void>()
  const expiry = Promise.withResolvers<{ accounts: QuotaAccount[]; codexAvailable: boolean }>()
  const published: (number | null | undefined)[] = []
  let current = account
  const quotas = quotaRefresh(async ({ includeCreditExpiry }) => {
    if (!includeCreditExpiry) return { accounts: [current], codexAvailable: true }
    expiryStarted.resolve()
    return expiry.promise
  }, snapshot => published.push(snapshot.accounts?.[0].resetCredits))

  const opening = quotas.refreshMenu()
  await expiryStarted.promise
  assert.deepEqual(published, [1])

  current = { ...account, resetCredits: 0 }
  await quotas.refreshMenu(true)
  assert.deepEqual(published, [1, 0])

  expiry.resolve({ accounts: [{ ...account, creditExpiry: 99 }], codexAvailable: true })
  assert.equal((await opening).accounts?.[0].resetCredits, 0)
  assert.deepEqual(published, [1, 0])
})

test("a corrected redirect uses the same terminal attempt; dismissing a pending attempt cancels it", async () => {
  for (const dismiss of [false, true]) {
    const inputs = ["bad", dismiss ? undefined : "correct"]
    const calls: string[] = []
    let complete = false
    const perform = accountActions({
      client: { rpc: () => ({ matchSignIn: async () => ({ newID: "new", label: "Work" }) }),
        credential: { update: async () => { calls.push("rename") } }, integration: { oauth: {
        connect: async () => { calls.push("connect"); return { data: { attemptID: "one", url: "about:blank", paste: true } } },
        status: async () => ({ data: { status: complete ? "complete" : "pending" } }),
        complete: async ({ attemptID, code }: { attemptID: string; code: string }) => {
          calls.push(`${attemptID}:${code}`)
          if (code === "bad") throw new Error("invalid redirect")
          complete = true
        },
        cancel: async () => { calls.push("cancel") },
      } } },
      ui: { dialog: { prompt: async () => inputs.shift() }, toast: { show() {} } },
    } as unknown as Plugin.Context, new AbortController().signal)
    assert.equal(await perform("Add account"), dismiss ? undefined : "Account added")
    assert.deepEqual(calls, ["connect", "one:bad", ...(dismiss ? ["cancel"] : ["one:correct", "rename"])])
  }
})

test("unknown 5h quota is n/a in the menu and details and falls back to weekly in the footer", () => {
  const week = { ...weekly, remaining: 84 }
  for (const readings of [[week], [week, { ...week, minutes: 300, remaining: null }]]) {
    const row = { ...account, windows: readings }
    assert.equal(badge(row), "Codex · Work · Weekly 84%")
    assert.deepEqual(pickerQuota(row), { short: "—", weekly: "84%", shortColor: undefined, weeklyColor: "#6bd68b", credits: "1", window: "5h" })
    assert.equal(accountDetails(row).quota[0].remaining, "Unavailable")
  }
  assert.equal(badge({ ...account, windows: [] }), "Codex · Work")
  assert.equal(badge(account), "Codex · Work · Weekly 0%")
  assert.equal(badge({ ...account, windows: [week, { ...weekly, minutes: 300 }] }), "Codex · Work · 5h 0%")
  assert.ok(!actions(account).includes("Switch to this account"))
  assert.deepEqual(actions({ ...account, state: "unavailable" }), ["Retry", "Reconnect", "Rename", "Remove"])
  assert.deepEqual(actions({ ...account, state: "reconnect", replacementID: "two" }), ["Reconnect", "Verify and replace old sign-in", "Rename", "Remove"])
})

test("account picker filters by label and distinguishes zero from unknown", () => {
  const other = { ...account, id: "two", label: "Side Workspace", active: false, resetCredits: 0 }
  assert.deepEqual(filterAccounts([account, other], " WORK "), [account, other])
  assert.deepEqual(filterAccounts([account, other], "side"), [other])
  assert.deepEqual(filterAccounts([account, other], "active"), [])
  assert.deepEqual(pickerQuota(other), { short: "—", weekly: "0%", shortColor: undefined, weeklyColor: "#ef6666", credits: "0", window: "5h" })
  assert.equal(pickerQuota({ ...other, windows: [{ ...weekly, remaining: 0.2 }] }).weekly, "<1%")
  assert.deepEqual(pickerQuota({ ...other, state: "reconnect" }), { short: "—", weekly: "—", shortColor: undefined, weeklyColor: undefined, credits: "—", window: "5h" })
})

test("compact account details distinguish exhausted and unavailable quota", () => {
  const now = new Date(2026, 11, 6, 16, 57, 10).getTime()
  const expiry = new Date(2026, 11, 13, 1, 46, 3).getTime()
  const view = accountDetails({
    ...account, summary: "owner@example.test · plus", observed: now, creditExpiry: expiry, resetCredits: 2,
    windows: [{ ...weekly, minutes: 300, remaining: 97, reset: now + 197 * 60000 }, weekly],
  }, now)
  assert.equal(view.title, "Work · Plus · Active")
  assert.equal(view.subtitle, "owner@example.test")
  const named = accountDetails({ ...account, email: "owner@example.test", plan: "team", workspaceName: "Studio" }, now)
  assert.equal(named.title, "Work · Team · Active")
  assert.equal(named.subtitle, "owner@example.test · Studio")
  assert.equal(view.checked, `Last checked ${new Date(now).toLocaleTimeString(undefined, { hour: "numeric", minute: "2-digit" })}`)
  assert.equal(view.credits, "Reset credits: 2")
  assert.match(view.expiry!, /^Next expires /)
  assert.deepEqual(view.quota, [
    { name: "5h", color: "#6bd68b", remaining: "97% left", filled: "▀".repeat(11), track: "▀", reset: "Resets in 3h 17m" },
    { name: "Weekly", color: "#ef6666", remaining: "0% left", filled: "", track: "▀".repeat(12), reset: "Reset time unavailable" },
  ])
  const unavailable = accountDetails({ ...account, active: false, windows: [{ ...weekly, remaining: null }] }, now)
  assert.equal(unavailable.title, "Work")
  assert.equal(unavailable.quota[1].remaining, "Unavailable")
  assert.equal(unavailable.quota[1].filled + unavailable.quota[1].track, "")
  const reconnect = accountDetails({ ...account, state: "reconnect", description: "Reconnect to view usage." }, now)
  assert.equal(reconnect.subtitle, "Reconnect to view usage.")
  assert.deepEqual(reconnect.quota, [])
  assert.equal(reconnect.credits, undefined)
})

test("cancel spends nothing and retry after unknown redemption reuses the original key", async () => {
  let confirm = false
  const keys: string[] = []
  const perform = accountActions({ ui: { dialog: { confirm: async () => confirm } },
    client: { rpc: () => ({ redeem: async ({ idempotencyKey }: { idempotencyKey: string }) => {
      keys.push(idempotencyKey)
      if (keys.length === 1) throw new Error("Response lost")
      return { outcome: "alreadyRedeemed" }
    } }) },
  } as unknown as Plugin.Context, new AbortController().signal)
  await perform("Use a reset credit", account)
  assert.equal(keys.length, 0)
  confirm = true
  await assert.rejects(perform("Use a reset credit", account))
  assert.equal(await perform("Use a reset credit", account), "Credit already redeemed.")
  assert.equal(keys[0], keys[1])
})

test("a replacement identity changed during confirmation cannot retire the original credential", async () => {
  const old = { ...account, state: "reconnect", replacementID: "two" }
  const replacement = { ...account, id: "two", active: false }
  let verified = false
  let writes = 0
  const perform = accountActions({ ui: { dialog: { confirm: async () => (verified = true) } },
    client: { credential: { update: () => writes++, remove: () => writes++ },
      rpc: () => ({ accounts: async () => [old, { ...replacement, identity: verified ? "changed" : replacement.identity }] }) },
  } as unknown as Plugin.Context, new AbortController().signal)
  await assert.rejects(perform("Verify and replace old sign-in", old), /Replacement changed/)
  assert.equal(writes, 0)
})
test("TUI renames saved sign-ins and only removes them after confirmation", async () => {
  const calls: unknown[] = []
  let confirmed = false
  const perform = accountActions({
    ui: { dialog: { prompt: async () => "  New name  ", confirm: async () => confirmed } },
    client: { rpc: () => ({}), credential: {
      update: async (input: unknown) => { calls.push(input) },
      remove: async (input: unknown) => { calls.push(input) },
    } },
  } as unknown as Parameters<typeof accountActions>[0], new AbortController().signal)
  assert.equal(await perform("Rename", account), "Account renamed.")
  await perform("Remove", account)
  assert.deepEqual(calls, [{ credentialID: account.id, label: "New name" }])
  confirmed = true
  assert.equal(await perform("Remove", account), "Account removed.")
  assert.deepEqual(calls.at(-1), { credentialID: account.id })
})

function localTime(reset: number) {
  return new Date(reset).toLocaleTimeString(undefined, { hour: "numeric", minute: "2-digit" })
}

test("usageSubtitle waits for all exhausted windows before counting an account reset", () => {
  const now = new Date(2026, 5, 1, 23, 45).getTime()
  const min = 60_000
  const other = { ...account, id: "other", windows: [] }
  const reset = new Date(now + 6360 * min)
  const day = reset.toLocaleDateString(undefined, { month: "short", day: "numeric" })
  const title = (short: number, week: number | null, remaining = 0) =>
    usageSubtitle([other, { ...account, windows: [
      { ...weekly, minutes: 300, remaining, reset: now + short * min },
      { ...weekly, reset: week === null ? null : now + week * min },
    ] }], now)

  assert.equal(title(74, 6360, 18), `Next reset in 4d 10h · ${day}, ${localTime(reset.getTime())} · 1 account`)
  assert.equal(title(74, 6360), `Next reset in 4d 10h · ${day}, ${localTime(reset.getTime())} · 1 account`)
  assert.equal(title(74, 30), `Next reset in 1h 14m · ${localTime(now + 74 * min)} · 1 account`)
  assert.equal(title(74, null), undefined)
})

test("usageSubtitle shows the earliest pending reset only when multiple accounts exist", () => {
  const now = 1_000_000
  const min = 60_000
  const first = {
    ...account,
    id: "first",
    windows: [
      { ...weekly, minutes: 300, remaining: 0, reset: now + 291 * min },
      { ...weekly, remaining: 68, reset: now + 10_000 * min },
    ],
  }
  const second = {
    ...account,
    id: "second",
    active: false,
    windows: [
      { ...weekly, minutes: 300, remaining: 0, reset: now + 283 * min },
      { ...weekly, remaining: 68, reset: now + 9_000 * min },
    ],
  }
  const past = {
    ...account,
    id: "past",
    active: false,
    windows: [{ ...weekly, minutes: 300, remaining: 0, reset: now - min }],
  }
  const reconnect = {
    ...account,
    id: "reconnect",
    state: "reconnect",
    active: false,
    windows: [{ ...weekly, minutes: 300, remaining: 0, reset: now + 10 * min }],
  }

  assert.equal(usageSubtitle(undefined, now), undefined)
  assert.equal(usageSubtitle([], now), undefined)
  assert.equal(usageSubtitle([second], now), undefined)
  assert.equal(usageSubtitle([first, second], now), `Next reset in 4h 43m · ${localTime(now + 283 * min)} · 1 account`)
  assert.equal(usageSubtitle([first, past, reconnect], now), `Next reset in 4h 51m · ${localTime(now + 291 * min)} · 1 account`)
  assert.equal(usageSubtitle([past, { ...account, windows: [weekly] }], now), undefined)
})
