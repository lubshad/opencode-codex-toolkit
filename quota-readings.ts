import { readUsage, type LegacyLogin } from "./legacy-codex"

export function quotaReadings() {
  const readings = new Map<string, { accountID: string; expires: number; result: ReturnType<typeof readUsage> }>()
  return {
    read(id: string, login: LegacyLogin) {
      const cached = readings.get(id)
      if (cached && cached.accountID === login.accountID && cached.expires > Date.now()) return cached.result
      const result = readUsage(login)
      const entry = { result, accountID: login.accountID, expires: Infinity }
      readings.set(id, entry)
      void result.then(({ windows }) => {
        const remaining = Math.min(100, ...windows.map(w => w.remaining ?? 100))
        const seconds = remaining <= 1 ? 5 : remaining <= 10 ? 15 : remaining <= 25 ? 30 : 60
        entry.expires = Date.now() + seconds * 1000
      }, () => {
        if (readings.get(id) === entry) readings.delete(id)
      })
      return result
    },
    refreshAfterMs(id?: string) {
      const expires = id === undefined ? undefined : readings.get(id)?.expires
      return expires != null && Number.isFinite(expires) ? Math.max(0, expires - Date.now()) : 60_000
    },
    invalidate(id: string) { readings.delete(id) },
    async rotationWindows(id: string, now: number) {
      const usage = await readings.get(id)?.result.catch(() => undefined)
      return usage?.windows.filter(w => now < (w.reset ?? w.observed + 300_000)) ?? []
    },
  }
}
