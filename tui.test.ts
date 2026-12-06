import assert from "node:assert/strict"
import { test } from "node:test"
import type { Plugin } from "@opencode/plugin/tui"
import { actions, badge, meter, summary, windows } from "./tui-display"
import { accountActions } from "./tui-actions"
import type { QuotaAccount } from "./quota-rpc"

const weekly = { minutes: 10080, remaining: 0, reset: null, observed: 0, source: "Codex snapshot" as const }
const account: QuotaAccount = { id: "one", identity: "original", label: "Work", active: true,
  state: "ready", description: "Team", windows: [weekly], resetCredits: 1 }

test("unknown 5h quota is n/a in the menu and details and falls back to weekly in the footer", () => {
  const week = { ...weekly, remaining: 84 }
  for (const readings of [[week], [week, { ...week, minutes: 300, remaining: null }]]) {
    const row = { ...account, windows: readings }
    assert.equal(badge(row), "Codex · Work · Weekly 84%")
    assert.equal(summary(row), "5h n/a · Week 84% · 1 reset credit")
    const { name, short } = windows(row)
    assert.equal(meter(name, short), "5h: n/a")
  }
  assert.equal(badge({ ...account, windows: [] }), "Codex · Work")
  assert.equal(badge(account), "Codex · Work · Weekly 0%")
  assert.equal(badge({ ...account, windows: [week, { ...weekly, minutes: 300 }] }), "Codex · Work · 5h 0%")
  assert.match(meter("Weekly", weekly), /░{16} 0% left/)
  assert.doesNotMatch(meter("Weekly", { ...weekly, remaining: null }), /[░█]|0%/)
  assert.ok(!actions(account).includes("Switch to this account"))
  assert.deepEqual(actions({ ...account, state: "reconnect", replacementID: "two" }), ["Reconnect", "Verify and replace old sign-in"])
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
