import type { Plugin } from "@opencode/plugin"
import { tokenHistoryCache } from "./token-history"
import { quotaReadings } from "./quota-readings"
import { creditExpiryCache } from "./credit-expiry-cache"
import { readWorkspaceName, type LegacyLogin, type redeemCredit } from "./legacy-codex"

type Cooldown = { until: number; known: boolean }

export function accountReadings(storage: Plugin.Context["storage"]) {
  const usage = quotaReadings()
  const history = tokenHistoryCache(storage)
  const expiry = creditExpiryCache(storage)
  const workspaceNames = new Map<string, {
    accountID: string; expires: number; result: ReturnType<typeof readWorkspaceName>
  }>()
  const pending = new Map<string, Promise<unknown>>()
  const redeeming = new Set<string>()

  // Read count and expiry as one operation; a reset cannot clear expiry between them.
  function run<T>(id: string, operation: () => Promise<T>) {
    const result = (pending.get(id) ?? Promise.resolve()).then(operation, operation)
    pending.set(id, result)
    const done = () => { if (pending.get(id) === result) pending.delete(id) }
    void result.then(done, done)
    return result
  }

  return {
    history,
    read: (id: string, login: LegacyLogin, includeCreditExpiry: boolean) => run(id, async () => {
      const reading = await usage.read(id, login)
      const creditExpiry = await expiry.read(id, reading.identity, reading.resetCredits, includeCreditExpiry, login).catch(() => null)
      return { ...reading, creditExpiry }
    }),
    workspaceName(id: string, login: LegacyLogin) {
      const cached = workspaceNames.get(id)
      if (cached?.accountID === login.accountID && cached.expires > Date.now()) return cached.result
      const result = readWorkspaceName(login).catch(() => undefined)
      const entry = { accountID: login.accountID, expires: Infinity, result }
      workspaceNames.set(id, entry)
      void result.then(name => {
        entry.expires = Date.now() + (name ? 15 * 60_000 : 60_000)
      })
      return result
    },
    refreshAfterMs: usage.refreshAfterMs,
    invalidate: usage.invalidate,
    recordCap: (id: string, now: number, reset?: number) => run(id, async () => {
      const previous = await storage.get(`quota/${id}`) as Cooldown | undefined
      if (reset || !previous?.known || previous.until <= now) {
        await storage.set(`quota/${id}`, { until: reset ?? now + 300_000, known: !!reset })
      }
    }),
    rotation: (id: string, now: number) => run(id, async () => {
      const cooldown = await storage.get(`quota/${id}`) as Cooldown | undefined
      if (cooldown && cooldown.until > now) return { cooldown, windows: [] }
      return { windows: await usage.rotationWindows(id, now) }
    }),
    async redeem(id: string, consume: () => ReturnType<typeof redeemCredit>) {
      if (redeeming.has(id)) throw new Error("A reset is already in progress.")
      redeeming.add(id)
      try {
        return await run(id, async () => {
          try {
            const outcome = await consume()
            if (outcome === "reset" || outcome === "alreadyRedeemed") await storage.remove(`quota/${id}`)
            return outcome
          } finally {
            usage.invalidate(id)
            await expiry.clear(id).catch(() => {})
          }
        })
      } finally { redeeming.delete(id) }
    },
    remove: (id: string) => run(id, async () => {
      usage.invalidate(id)
      workspaceNames.delete(id)
      await history.remove(id)
      try { await expiry.clear(id) }
      finally { await storage.remove(`quota/${id}`) }
    }),
  }
}

export type AccountReadings = ReturnType<typeof accountReadings>
