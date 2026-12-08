import type { OpenCodeClient } from "@opencode/client"
import { quotaRpc, type QuotaAccount } from "./quota-rpc"
import { replaceAccount } from "./account-workflows"

export async function replaceSignIn(client: OpenCodeClient, oldID: string,
  confirmed: Pick<QuotaAccount, "id" | "identity">, signal?: AbortSignal) {
  return replaceAccount(client.credential, () => client.rpc(quotaRpc).accounts({}, { signal }) as Promise<QuotaAccount[]>, oldID, confirmed, signal)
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
