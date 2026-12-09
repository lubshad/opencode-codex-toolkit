import assert from "node:assert/strict"
import { test } from "node:test"
import type { OpenCodeClient } from "@opencode/client"
import { redeemResetCredit, replaceSignIn } from "./account-operations"

test("retirement only follows a successful handoff, without selecting an inactive replacement unnecessarily", async () => {
  let active = true
  const writes: string[] = []
  const candidate = { id: "new", identity: "verified" }
  const client = {
    rpc: () => ({ accounts: async () => [{ id: "old", identity: candidate.identity, replacementID: "new", label: "Work", active }, candidate] }),
    credential: {
      update: async ({ label }: { label: string }) => { writes.push(`rename:${label}`) },
      activate: async () => { writes.push("activate"); throw new Error("selection failed") },
      remove: async ({ credentialID }: { credentialID: string }) => { writes.push(`remove:${credentialID}`) },
    },
  } as unknown as OpenCodeClient
  await assert.rejects(replaceSignIn(client, "old", candidate), /selection failed/)
  assert.deepEqual(writes, ["rename:Work", "activate"])
  active = false
  writes.length = 0
  await replaceSignIn(client, "old", candidate)
  assert.deepEqual(writes, ["rename:Work", "remove:old"])
})

test("an ambiguous redemption retains only its own key until a known outcome", async () => {
  const keys: string[] = []
  const client = { rpc: () => ({ redeem: async ({ idempotencyKey }: { idempotencyKey: string }) => {
    keys.push(idempotencyKey)
    if (keys.length === 1) throw new Error("lost reply")
    if (keys.length === 3) return { outcome: "unrecognized" }
    return { outcome: "alreadyRedeemed" }
  } }) } as unknown as OpenCodeClient
  const first = { id: "one", identity: "workspace" }
  await assert.rejects(redeemResetCredit(client, first))
  await redeemResetCredit(client, { ...first, id: "two" })
  await assert.rejects(redeemResetCredit(client, first), /Unknown reset outcome/)
  await redeemResetCredit(client, first)
  await redeemResetCredit(client, first)
  assert.notEqual(keys[0], keys[1])
  assert.equal(keys[0], keys[2])
  assert.equal(keys[2], keys[3])
  assert.notEqual(keys[3], keys[4])
})
