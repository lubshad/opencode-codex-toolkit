import assert from "node:assert/strict"
import { test } from "node:test"
import { quotaRefresh } from "./rune/quota-refresh.js"
import type { QuotaAccount, QuotaStatus } from "./quota-rpc"

const row = (id: string): QuotaAccount => ({
  id, active: true, label: id, identity: id, state: "ready", description: "", windows: [], resetCredits: 0,
})
const status = (id: string): QuotaStatus => ({ accounts: [row(id)], codexAvailable: true })

test("a late full reply cannot return an older selection to the account picker", async () => {
  const old = Promise.withResolvers<QuotaStatus>()
  const requests: boolean[] = []
  const published: (string | undefined)[] = []
  const client = quotaRefresh(async ({ activeOnly }) => {
    requests.push(activeOnly)
    return requests.length === 1 ? old.promise : status("new")
  }, snapshot => published.push(snapshot.active?.id))

  const opening = client.refresh({ includeCreditExpiry: true })
  await client.refreshBadge() // Normal polling does not overtake the full read.
  assert.deepEqual(requests, [false])
  await client.refreshBadge(true) // Account switch promotes a new full read.
  old.resolve(status("old"))
  assert.equal((await opening).accounts?.[0].id, "new")
  assert.deepEqual(requests, [false, false])
  assert.deepEqual(published, ["new"])
})

test("a background failure preserves the last good account reading", async () => {
  const client = quotaRefresh(async ({ activeOnly }) => {
    if (activeOnly) throw new Error("Temporarily offline")
    return status("work")
  }, () => {})
  await client.refresh()
  const snapshot = await client.refreshBadge()
  assert.equal(snapshot.active?.id, "work")
  assert.equal(snapshot.error, false)
})

test("a run finishing during a menu read queues a single activity refresh", async () => {
  const opening = Promise.withResolvers<QuotaStatus>()
  const requests: unknown[] = []
  const client = quotaRefresh(async options => {
    requests.push(options)
    return requests.length === 1 ? opening.promise : status("new")
  }, () => {})
  const menu = client.refreshMenu()
  const final = client.refreshActivity()
  const overlap = client.refreshActivity()
  opening.resolve(status("old"))
  const [, result] = await Promise.all([menu, final, overlap])
  assert.equal(result.active?.id, "new")
  assert.equal(requests.length, 2)
})

test("only a deliberate manual refresh requests fresh provider data", async () => {
  const flags: unknown[] = []
  const client = quotaRefresh(async options => { flags.push(options.manual); return status("work") }, () => {})
  await client.refreshMenu(true)
  await client.refreshManual()
  assert.deepEqual(flags, [undefined, true])
})
