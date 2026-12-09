import type { QuotaAccount } from "./quota-rpc"

type Account = Pick<QuotaAccount, "id" | "identity">
type Request = Account & { idempotencyKey: string }
type Keys = Map<string, string>

// Only a recognized outcome resolves an ambiguous spend. A retry on the
// same server and account must use the original key until then.
export function resetCreditAttempts<Scope>(
  scopes: Pick<Map<Scope, Keys>, "get" | "set">,
  createKey: () => string,
) {
  return async (scope: Scope, { id, identity }: Account, send: (request: Request) => Promise<{ outcome: unknown }>) => {
    let keys = scopes.get(scope)
    if (!keys) scopes.set(scope, keys = new Map())
    const subject = JSON.stringify([id, identity])
    const idempotencyKey = keys.get(subject) ?? createKey()
    keys.set(subject, idempotencyKey)
    const { outcome } = await send({ id, identity, idempotencyKey })
    if (outcome !== "reset" && outcome !== "nothingToReset" && outcome !== "noCredit" && outcome !== "alreadyRedeemed") {
      throw new Error("Unknown reset outcome")
    }
    if (keys.get(subject) === idempotencyKey) keys.delete(subject)
    return outcome
  }
}
