import { test } from "node:test"
import assert from "node:assert/strict"
import { matchSignIn } from "../quota/status"
import { importAccounts } from "./workflows"
import { beginBrowserSignIn } from "../auth/browser-sign-in"
import type { MatchRequest, QuotaAccount } from "../quota/rpc"

function backup(id: string, expires: number, workspace = "team") {
  return { id, label: "Backup", integrationID: "openai", active: false,
    value: { type: "oauth", methodID: "chatgpt-browser", access: "fixture", refresh: "fixture", expires,
      metadata: { accountID: workspace } } }
}

function fixture() {
  const rows = [{ ...backup("old", 200), label: "Work" }]
  let active = "old"
  const accounts = async () => rows.map(({ id, label, value }): QuotaAccount => ({
    id, label, active: id === active, state: value.metadata.accountID === "offline" ? "unavailable" : "ready",
    identity: JSON.stringify(["owner@example.test", value.metadata.accountID]), windows: [], description: "", resetCredits: null,
  }))
  const match = async (request: MatchRequest) =>
    matchSignIn(await accounts(), request, new Map(rows.map(row => [row.id, row.value.expires])))
  const credential = {
    create: async (entry: ReturnType<typeof backup>) => {
      const id = entry.id ?? "staged"
      assert.ok(!rows.some(row => row.id === id))
      rows.push({ ...entry, id })
      return { id }
    },
    update: async ({ credentialID, label }: { credentialID: string; label: string }) => {
      rows.find(row => row.id === credentialID)!.label = label
    },
    activate: async ({ credentialID }: { credentialID: string }) => { active = credentialID },
    remove: async ({ credentialID }: { credentialID: string }) => {
      assert.notEqual(active, credentialID)
      const index = rows.findIndex(row => row.id === credentialID)
      assert.notEqual(index, -1)
      rows.splice(index, 1)
    },
  } as unknown as Parameters<typeof importAccounts>[0]
  return { rows, active: () => active, credential, match,
    restore: (...entries: ReturnType<typeof backup>[]) =>
      importAccounts(credential, accounts, match, [JSON.stringify(entries)]) }
}

test("Add account retires a matching sign-in only after selecting the new one", async () => {
  const { rows, active, credential, match } = fixture()
  const login = await beginBrowserSignIn({
    connect: async ({ label }: { label: string }) => {
      rows.push({ ...backup("new", 300), label })
      return { data: { attemptID: "attempt" } }
    },
    status: async () => ({ data: { status: "complete" } }),
  } as unknown as Parameters<typeof beginBrowserSignIn>[0], {
    match, credential, plan: async () => assert.fail("Unexpected reconnect"),
  })
  await login.status()
  assert.equal(login.message(), "Account updated")
  assert.deepEqual(rows.map(row => [row.id, row.label]), [["new", "Work"]])
  assert.equal(active(), "new")
})

test("import updates by verified workspace with either the same or a different source ID", async () => {
  for (const id of ["old", "other"]) {
    const { restore, rows, active } = fixture()
    const result = await restore(backup(id, 300), backup("personal", 400, "personal"))
    assert.deepEqual(result, { saved: 2, updated: 1, reconnect: 0, reconnectActive: false })
    assert.deepEqual(rows.map(row => [row.label, row.value.expires]), [["Work", 300], ["Backup", 400]])
    assert.equal(active(), rows[0].id)
  }
})

test("older, equal, mismatched and unverified collisions leave the working account intact", async () => {
  for (const entry of [backup("other", 100), backup("old", 200), backup("old", 300, "personal"), backup("old", 300, "offline")]) {
    const { restore, rows, active } = fixture()
    const result = await restore(entry, backup("extra", 400, "second"))
    assert.deepEqual(result, { saved: 1, skipped: 1, reconnect: 0, reconnectActive: false })
    assert.deepEqual(rows.map(row => row.id), ["old", "extra"])
    assert.equal(active(), "old")
  }
})