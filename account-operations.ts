import type { OpenCodeClient } from "@opencode/client"
import { quotaRpc, type QuotaAccount } from "./quota-rpc"

export async function replaceSignIn(client: OpenCodeClient, oldID: string,
  confirmed: Pick<QuotaAccount, "id" | "identity">, signal?: AbortSignal) {
  const options = { signal }
  const latest = await client.rpc(quotaRpc).accounts({}, options) as QuotaAccount[]
  const old = latest.find(row => row.id === oldID)
  if (!old || old.id === confirmed.id || old.identity !== confirmed.identity || old.replacementID !== confirmed.id ||
    !latest.some(row => row.id === confirmed.id && row.identity === confirmed.identity)) {
    throw new Error("Replacement changed.")
  }
  await client.credential.update({ credentialID: confirmed.id, label: old.label }, options)
  if (old.active) await client.credential.activate({ credentialID: confirmed.id }, options)
  await client.credential.remove({ credentialID: old.id }, options)
}

// A lost response is ambiguous. Keep the key for this client and workspace
// until the server reports a known outcome, including "alreadyRedeemed".
const attempts = new WeakMap<OpenCodeClient, Map<string, string>>()

export async function redeemResetCredit(client: OpenCodeClient, account: Pick<QuotaAccount, "id" | "identity">, signal?: AbortSignal) {
  const { id, identity } = account
  let keys = attempts.get(client)
  if (!keys) attempts.set(client, keys = new Map())
  const subject = JSON.stringify([id, identity])
  const key = keys.get(subject) ?? crypto.randomUUID()
  keys.set(subject, key)
  const { outcome } = await client.rpc(quotaRpc).redeem({ id, identity, idempotencyKey: key }, { signal }) as { outcome: string }
  if (keys.get(subject) === key) keys.delete(subject)
  return outcome
}
