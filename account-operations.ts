import type { OpenCodeClient } from "@opencode/client"
import { quotaRpc, type MatchPlan, type MatchRequest, type QuotaAccount, type ReconnectPlan, type ReconnectRequest } from "./quota-rpc"
import { replaceAccount } from "./account-workflows"
import { resetCreditAttempts } from "./reset-credit"

export function signInTarget(client: OpenCodeClient, account?: QuotaAccount, signal?: AbortSignal) {
  return { account, credential: client.credential,
    match: (request: MatchRequest) => client.rpc(quotaRpc).matchSignIn(request, { signal }) as Promise<MatchPlan>,
    plan: (request: ReconnectRequest) => client.rpc(quotaRpc).reconnectPlan(request, { signal }) as Promise<ReconnectPlan> }
}

export async function replaceSignIn(client: OpenCodeClient, oldID: string,
  confirmed: Pick<QuotaAccount, "id" | "identity">, signal?: AbortSignal) {
  return replaceAccount(client.credential, () => client.rpc(quotaRpc).accounts({}, { signal }) as Promise<QuotaAccount[]>, oldID, confirmed, signal)
}

const redeem = resetCreditAttempts(new WeakMap<OpenCodeClient, Map<string, string>>(), () => crypto.randomUUID())

export function redeemResetCredit(client: OpenCodeClient, account: Pick<QuotaAccount, "id" | "identity">, signal?: AbortSignal) {
  return redeem(client, account, request => client.rpc(quotaRpc).redeem(request, { signal }) as Promise<{ outcome: unknown }>)
}
