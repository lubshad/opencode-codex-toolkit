import type { Plugin } from "@opencode/plugin"
import { availableCreditExpiries, type LegacyLogin } from "../auth/legacy-codex"

export function creditExpiryCache(storage: Plugin.Context["storage"]) {
  // Serialize reads, replacements and redemption invalidation for the same sign-in.
  const pending = new Map<string, Promise<unknown>>()
  function run<T>(id: string, job: () => Promise<T>) {
    const result = (pending.get(id) ?? Promise.resolve()).then(job, job)
    pending.set(id, result)
    const done = () => { if (pending.get(id) === result) pending.delete(id) }
    void result.then(done, done)
    return result
  }
  return {
    clear: (id: string) => run(id, () => storage.remove(`credit-expiry/${id}`)),
    read: (id: string, identity: string, count: number | null, details: boolean, login: LegacyLogin) => run(id, async () => {
      if (count === null) return null
      const key = `credit-expiry/${id}`
      const saved = await storage.get(key)
      const now = Date.now()
      if (count > 0 && saved && typeof saved === "object" && "identity" in saved && saved.identity === identity &&
        Array.isArray(saved.credits) && saved.credits.length === count) {
        let next: number | null = null
        const valid = saved.credits.every(c => {
          if (!c || typeof c !== "object" || Array.isArray(c) || typeof c.id !== "string") return false
          if (c.expiry === null) return true
          if (typeof c.expiry !== "number" || c.expiry <= now) return false
          next = Math.min(next ?? Infinity, c.expiry)
          return true
        })
        if (valid) return next
      }
      if (saved !== undefined) await storage.remove(key)
      if (!details || count === 0) return null
      const credits = await availableCreditExpiries(login)
      const observed = Date.now()
      if (credits.length === count && new Set(credits.map(c => c.id)).size === count &&
        credits.every(c => c.expiry === null || c.expiry > observed))
        await storage.set(key, { identity, credits })
      return credits.reduce<number | null>((next, c) =>
        c.expiry !== null && c.expiry > observed ? Math.min(next ?? Infinity, c.expiry) : next, null)
    }),
  }
}
