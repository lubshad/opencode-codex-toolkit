import { readUsage, type LegacyLogin } from "../auth/legacy-codex"

export const inactiveInterval = 15 * 60_000
export type ReadPolicy = "active" | "inactive" | "manual" | "cached"
type Entry = {
  accountID: string
  active: number
  inactive: number
  observed?: number
  pending: boolean
  result: ReturnType<typeof readUsage>
}

export function quotaReadings(clock = () => Date.now()) {
  const readings = new Map<string, Entry>()
  let notify = () => {}

  function read(id: string, login: LegacyLogin, policy: ReadPolicy = "active") {
    const previous = readings.get(id)
    const cached = previous?.accountID === login.accountID ? previous : undefined
    // A notification only redisplays existing observations. It cannot cause a
    // new provider request and another notification.
    if (policy === "cached") return cached?.result ?? Promise.reject(new Error("No cached quota"))
    if (cached && (cached.pending || (policy !== "manual" && cached[policy] > clock()))) return cached.result

    const result = readUsage(login)
    const entry: Entry = { result, accountID: login.accountID, active: Infinity, inactive: Infinity,
      observed: cached?.observed, pending: true }
    readings.set(id, entry)
    function settled() {
      entry.pending = false
      if (readings.get(id) === entry) notify()
    }
    void result.then(({ windows, observed }) => {
      const remaining = Math.min(100, ...windows.map(w => w.remaining ?? 100))
      const seconds = remaining <= 1 ? 5 : remaining <= 10 ? 15 : remaining <= 25 ? 30 : 60
      const now = clock()
      const reset = Math.min(...windows.map(w => w.reset != null && w.reset > now ? w.reset : Infinity))
      entry.active = Math.min(reset, now + seconds * 1000)
      entry.inactive = Math.min(reset, now + inactiveInterval)
      entry.observed = observed
      settled()
    }, () => {
      // Remember the failure for automatic reads. Explicit refresh can retry immediately.
      entry.active = clock() + 60_000
      entry.inactive = clock() + inactiveInterval
      settled()
    })
    return result
  }

  return {
    read,
    onChange(listener: () => void) { notify = listener },
    current(id: string) { return readings.get(id) },
    refreshAfterMs(id?: string, policy: "active" | "inactive" = "active") {
      const expires = id === undefined ? undefined : readings.get(id)?.[policy]
      return expires != null && Number.isFinite(expires) ? Math.max(0, expires - clock()) : 60_000
    },
    invalidate(id: string) { readings.delete(id) },
    async rotationWindows(id: string, now: number) {
      const usage = await readings.get(id)?.result.catch(() => undefined)
      return usage?.windows.filter(w => now < (w.reset ?? w.observed + 300_000)) ?? []
    },
  }
}
