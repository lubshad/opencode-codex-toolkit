import type { Plugin } from "@opencode/plugin"
import { quotaReadings } from "./quota-readings"
import { creditExpiryCache } from "./credit-expiry-cache"
import type { LegacyLogin, redeemCredit } from "./legacy-codex"

type Cooldown = { until: number; known: boolean }

export function accountReadings(storage: Plugin.Context["storage"]) {
  const usage = quotaReadings()
  const expiry = creditExpiryCache(storage)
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
    read: (id: string, login: LegacyLogin, includeCreditExpiry: boolean) => run(id, async () => {
      const reading = await usage.read(id, login)
      const creditExpiry = await expiry.read(id, reading.identity, reading.resetCredits, includeCreditExpiry, login).catch(() => null)
      return { ...reading, creditExpiry }
    }),
    refreshAfterMs: usage.refreshAfterMs,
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
      try { await expiry.clear(id) }
      finally { await storage.remove(`quota/${id}`) }
    }),
  }
}

export type AccountReadings = ReturnType<typeof accountReadings>
