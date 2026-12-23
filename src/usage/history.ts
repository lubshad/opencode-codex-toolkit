import type { Plugin } from "@opencode/plugin"
import { legacyLogin, readDailyUsage, type LegacyLogin } from "../auth/legacy-codex"
import type { TokenHistory } from "../quota/rpc"

type Snapshot = { accountID: string; attempted: string; updated: string; days: Record<string, number> }

function localDate(now: Date) {
  return [now.getFullYear(), String(now.getMonth() + 1).padStart(2, "0"), String(now.getDate()).padStart(2, "0")].join("-")
}

export function tokenHistoryCache(storage: Plugin.Context["storage"], fetchDays = readDailyUsage) {
  const pending = new Map<string, Promise<Snapshot>>()
  async function load(id: string, login: LegacyLogin | undefined, today: string) {
    const key = `history/${id}`
    const stored = await storage.get(key) as Snapshot | undefined
    const saved = stored && (!login || login.accountID === stored.accountID) ? stored : undefined
    const snapshot = saved ?? { accountID: login?.accountID ?? "", attempted: "", updated: "", days: {} }
    if (!login?.accountID || snapshot.attempted === today) return snapshot

    // Persist the attempt first so failures and restarts cannot cause a retry loop.
    const attempt = { ...snapshot, attempted: today }
    try {
      await storage.set(key, attempt)
      const days = await fetchDays(login)
      const result = { ...attempt, updated: today, days: { ...snapshot.days, ...days } }
      await storage.set(key, result)
      return result
    } catch {
      return attempt
    }
  }
  return {
    async cachedMonth(id: string, accountID: string, now: number) {
      if (!accountID) return
      const snapshot = await storage.get(`history/${id}`) as Snapshot | undefined
      const today = localDate(new Date(now))
      if (snapshot?.accountID !== accountID || snapshot.updated !== today) return
      const days = Object.entries(snapshot.days).filter(([date]) => date.startsWith(today.slice(0, 8)) && date <= today)
      if (days.length) return days.reduce((sum, [, tokens]) => sum + tokens, 0)
    },
    read(id: string, login: LegacyLogin | undefined, today: string) {
      const running = pending.get(id)
      if (running) return running
      const result = load(id, login, today).finally(() => pending.delete(id))
      pending.set(id, result)
      return result
    },
    async remove(id: string) {
      await pending.get(id)?.catch(() => {})
      await storage.remove(`history/${id}`)
    },
  }
}

// Fetch on the server's local calendar. Keep API dates verbatim.
export async function tokenHistory(ctx: Plugin.Context, cache: ReturnType<typeof tokenHistoryCache>): Promise<TokenHistory> {
  const now = new Date()
  const today = localDate(now)
  const tomorrow = new Date(now.getFullYear(), now.getMonth(), now.getDate() + 1)
  const { data } = await ctx.integration.get({ integrationID: "openai" })
  const connections = data.connections.flatMap(c => c.type === "credential" && c.method === "oauth" ? [c] : [])
  const resolved = await Promise.all(connections.map(async account => {
    const value = await ctx.integration.connection.resolve(account).catch(() => undefined)
    const login = legacyLogin(value)
    const email = value?.type === "oauth" && value.metadata?.email
    const identity = login?.accountID && typeof email === "string" && email
      ? JSON.stringify([email.toLowerCase(), login.accountID]) : account.id
    return { account, login, identity }
  }))
  const unique = new Map(resolved.map(entry => [entry.identity, entry]))
  const accounts = await Promise.all([...unique.values()].map(async ({ account, login }) => {
    const { id, label } = account
    const snapshot = await cache.read(id, login, today).catch(() => undefined)
    const days = Object.entries(snapshot?.days ?? {}).map(([date, tokens]) => ({ date, tokens }))
    return { id, label, stale: snapshot?.updated !== today, days }
  }))
  return { today, accounts, refreshAfterMs: Math.max(1000, tomorrow.getTime() - Date.now()) }
}
