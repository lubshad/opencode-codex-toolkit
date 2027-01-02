import type { Plugin } from "@opencode/plugin"
import { createHash } from "node:crypto"
import { tokenHistoryCache } from "../usage/history"
import { inactiveInterval as recheckMs, quotaReadings, type ReadPolicy } from "../quota/readings"
import { creditExpiryCache } from "../quota/credit-expiry-cache"
import { readWorkspaceName, type LegacyLogin, type redeemCredit } from "../auth/legacy-codex"

type Cooldown = { until: number; known: boolean; nextCheck?: number; cappedAt?: number }
type WarmResult = "active" | "warmed" | "pending" | "unconfirmed" | "blocked" | "failed" | "capped" | "skipped"
type WarmRecord = { at?: number; result?: WarmResult; reason?: string; lastWarmedAt?: number; recoveredAt?: number }

export function tokenFingerprint(access: string) {
  return createHash("sha256").update(access).digest("hex")
}

export function accountReadings(storage: Plugin.Context["storage"], clock = () => Date.now()) {
  const usage = quotaReadings(clock)
  const rejected = new Map<string, string>()
  function rejectedLogin(id: string, access: string) {
    return rejected.has(id) && rejected.get(id) === tokenFingerprint(access)
  }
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

  async function block(id: string) {
    return await storage.get(`quota/${id}`) as Cooldown | undefined
  }

  async function recover(id: string, time: number) {
    const key = `warm/${id}`
    const previous = await storage.get(key) as WarmRecord | undefined
    await storage.set(key, { ...previous, recoveredAt: time })
    await storage.remove(`quota/${id}`)
  }

  // This runs inside the per-account queue. A fresh dashboard read can resolve a
  // block before the next scheduled check; a cached pre-cap read cannot.
  async function reconcile(id: string, reading: Awaited<ReturnType<typeof usage.read>>, current?: Cooldown) {
    const time = clock()
    if (current?.cappedAt && reading.observed < current.cappedAt) return current
    if (reading.included) {
      if (current && current.until > time) await recover(id, time)
      return undefined
    }
    const exhausted = reading.windows.filter(w => w.remaining === 0)
    const resets = exhausted.map(w => w.reset).filter((t): t is number => t !== null && t > time)
    const until = exhausted.length && resets.length === exhausted.length
      ? Math.max(...resets) : current?.until
    if (!until || until <= time) return undefined
    const updated = { ...current, until, known: resets.length > 0 || !!current?.known,
      nextCheck: reading.observed + recheckMs }
    if (current?.until !== updated.until || current.nextCheck !== updated.nextCheck) {
      await storage.set(`quota/${id}`, updated)
    }
    return updated
  }

  async function scan<T>(prefix: string) {
    const records = new Map<string, T>()
    let after: string | undefined
    do {
      const page = await storage.scan({ prefix, after, limit: 100 })
      for (const { key, value } of page.entries) records.set(key.slice(prefix.length), value as T)
      after = page.next
    } while (after)
    return records
  }

  // Only local metadata is needed on the normal message path. Read persisted
  // state so a recovery in another window or before a restart is not lost.
  async function recoveryCandidates(start: number, now: number) {
    const [blocks, results] = await Promise.all([scan<Cooldown>("quota/"), scan<WarmRecord>("warm/")])
    const ids = new Map<string, "check" | "warm" | "verify" | "final-check" | "retry">()
    for (const [id, cooldown] of blocks) {
      if (cooldown.until <= now || (cooldown.nextCheck ?? 0) > now) continue
      ids.set(id, (results.get(id)?.lastWarmedAt ?? -1) >= start ? "check" : "warm")
    }
    for (const [id, record] of results) {
      const at = record.at ?? -1
      if (at >= start && now - at >= 5 * 60_000 && !ids.has(id) && (blocks.get(id)?.until ?? 0) <= now) {
        // Older releases accepted EOF as success and stored no verification reason.
        if (record.result === "pending" || (record.result === "warmed" && !record.reason)) {
          ids.set(id, record.reason === "retry-completed" ? "final-check" : "verify")
        } else if (record.result === "failed" && record.reason === "request-failed") {
          ids.set(id, "retry")
        }
        if (ids.has(id)) continue
      }
      if ((record.lastWarmedAt ?? -1) >= start) continue
      const cooldown = blocks.get(id)
      if (cooldown && cooldown.until > now) continue
      if ((record.recoveredAt ?? -1) >= start ||
          (record.result === "blocked" && (record.at ?? -1) >= start && cooldown && cooldown.until <= now)) {
        ids.set(id, "warm")
      }
    }
    return ids
  }

  function recordWarm(id: string, at: number, result: WarmResult, reason?: string) {
    return run(id, async () => {
      const key = `warm/${id}`
      const previous = await storage.get(key) as WarmRecord | undefined
      const lastWarmedAt = result === "warmed" || result === "active" ? at : previous?.lastWarmedAt
      await storage.set(key, { at, result, ...(reason ? { reason } : {}),
        ...(lastWarmedAt != null ? { lastWarmedAt } : {}) })
    })
  }

  return {
    history, recoveryCandidates, recordWarm,
    rejectedLogin,
    rejectLogin(id: string, fingerprint: string) {
      rejected.set(id, fingerprint)
      usage.invalidate(id)
    },
    recordUse(id: string, accountID: string) {
      const at = clock()
      return run(id, () => storage.set(`last-use/${id}`, { accountID, at }))
    },
    async lastUse(id: string, accountID: string) {
      const saved = await storage.get(`last-use/${id}`) as { accountID: string; at: number } | undefined
      return saved?.accountID === accountID ? saved.at : 0
    },
    onChange: usage.onChange,
    lastChecked: (id: string) => usage.current(id)?.observed,
    due(id: string, active: boolean) {
      const entry = usage.current(id)
      return !entry || entry[active ? "active" : "inactive"] <= clock()
    },
    read(id: string, login: LegacyLogin, includeCreditExpiry: boolean, policy: ReadPolicy = "active") {
      // A manual request queued behind another live read shares its result.
      const before = usage.current(id)
      return run(id, async () => {
        const current = usage.current(id)
        const mode = policy === "manual" && (before?.pending || current !== before) ? "active" : policy
        const reading = await usage.read(id, login, mode)
        if (mode !== "cached") {
          try {
            await reconcile(id, reading, await block(id))
          } catch { /* A storage failure must not hide a verified quota reading. */ }
        }
        const creditExpiry = await expiry.read(id, reading.identity, reading.resetCredits, includeCreditExpiry, login).catch(() => null)
        return { ...reading, creditExpiry }
      })
    },
    workspaceName(id: string, login: LegacyLogin, cachedOnly = false) {
      const cached = workspaceNames.get(id)
      if (cached?.accountID === login.accountID && cached.expires > Date.now()) return cached.result
      if (cachedOnly) return cached?.accountID === login.accountID ? cached.result : undefined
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
      usage.invalidate(id)
      const previous = await block(id)
      const keep = !reset && previous?.known && previous.until > now
      await storage.set(`quota/${id}`, {
        until: keep ? previous.until : reset ?? now + 300_000, known: !!(keep || reset),
        cappedAt: now, nextCheck: now + recheckMs,
      })
    }),
    rotation: (id: string, now: number, resolve?: () => Promise<LegacyLogin | undefined>, purpose: "rotation" | "warming" = "rotation") => run(id, async () => {
      const cooldown = await block(id)
      if (!cooldown || cooldown.until <= now) {
        if (!resolve || purpose === "warming") return { windows: await usage.rotationWindows(id, now) }
        try {
          const login = await resolve()
          if (!login || rejectedLogin(id, login.access)) return { windows: [], unavailable: true }
          const reading = await usage.read(id, login, "inactive")
          const blocked = await reconcile(id, reading, cooldown)
          return { windows: reading.windows, cooldown: blocked, unavailable: !reading.included }
        } catch {
          return { windows: [], unavailable: true }
        }
      }
      if (!resolve || (cooldown.nextCheck ?? 0) > now) return { cooldown, windows: [] }
      // Reserve the next check before networking, including failures and restarts.
      const deferred = { ...cooldown, nextCheck: now + recheckMs }
      await storage.set(`quota/${id}`, deferred)
      try {
        const login = await resolve()
        if (!login || rejectedLogin(id, login.access)) return { cooldown: deferred, windows: [], reason: "credential-unavailable" }
        const reading = await usage.read(id, login)
        const remaining = await reconcile(id, reading, deferred)
        if (!remaining && reading.included) return { windows: reading.windows }
        return { cooldown: remaining ?? deferred, windows: [] }
      } catch {
        return { cooldown: deferred, windows: [], reason: "quota-unavailable" }
      }
    }),
    async redeem(id: string, consume: () => ReturnType<typeof redeemCredit>) {
      if (redeeming.has(id)) throw new Error("A reset is already in progress.")
      redeeming.add(id)
      try {
        return await run(id, async () => {
          try {
            const outcome = await consume()
            if (outcome === "reset" || outcome === "alreadyRedeemed") await recover(id, clock())
            return outcome
          } finally {
            usage.invalidate(id)
            await expiry.clear(id).catch(() => {})
          }
        })
      } finally { redeeming.delete(id) }
    },
    remove: (id: string) => run(id, async () => {
      rejected.delete(id)
      usage.invalidate(id)
      workspaceNames.delete(id)
      await storage.remove(`warm/${id}`)
      await storage.remove(`last-use/${id}`)
      await history.remove(id)
      try { await expiry.clear(id) }
      finally { await storage.remove(`quota/${id}`) }
    }),
  }
}

export type AccountReadings = ReturnType<typeof accountReadings>
