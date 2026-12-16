/** @typedef {import("../quota-rpc").QuotaAccount} Account */
/** @typedef {{activeOnly?: boolean, includeCreditExpiry?: boolean, force?: boolean, manual?: boolean, background?: boolean, cached?: boolean, signal?: AbortSignal}} RefreshOptions */
/** @typedef {{accounts: Account[] | undefined, active: Account | undefined, error: boolean, refreshAfterMs?: number}} Snapshot */

function quotaAccountCache() {
  /** @type {Map<string, Account[]>} */
  const accounts = new Map()
  /** @type {Map<string, Account>} */
  const activeAccounts = new Map()
  return {
    /** @param {string} key */
    get(key) { return accounts.get(key) },
    /** @param {string} key @param {Account[]} rows */
    set(key, rows) {
      accounts.delete(key)
      accounts.set(key, rows)
      if (accounts.size > 20) accounts.delete(accounts.keys().next().value)
    },
    /** @param {string} serverID */
    getActive(serverID) { return activeAccounts.get(serverID) },
    /** @param {string} serverID @param {Account | undefined} active */
    setActive(serverID, active) {
      activeAccounts.delete(serverID)
      if (active) activeAccounts.set(serverID, active)
      if (activeAccounts.size > 20) activeAccounts.delete(activeAccounts.keys().next().value)
    },
  }
}

/**
 * Owns reply precedence and retains full account details across active-only reads.
 * @param {(options: {activeOnly: boolean, includeCreditExpiry: boolean, manual?: boolean, background?: boolean, cached?: boolean, signal?: AbortSignal}) => Promise<import("../quota-rpc").QuotaStatus>} request
 * @param {(snapshot: Snapshot) => void} publish
 * @param {Pick<Snapshot, "active" | "accounts">} [cached]
 */
function quotaRefresh(request, publish, cached) {
  /** @type {Snapshot} */
  let snapshot = { accounts: cached?.accounts, active: cached?.active, error: false }
  /** @type {{activeOnly: boolean, includeCreditExpiry: boolean, signal?: AbortSignal, result: Promise<Snapshot>} | undefined} */
  let latest
  let pending = false
  let disposed = false
  /** @type {Promise<Snapshot> | undefined} */
  let activity
  /** @type {Promise<Snapshot> | undefined} */
  let manualRead

  function applyActive(accounts, active, includeCreditExpiry) {
    return accounts?.map(account => {
      if (account.id !== active?.id) return account.active ? { ...account, active: false } : account
      const same = account.identity === active.identity && account.state === active.state
      return {
        ...active,
        creditExpiry: same && !includeCreditExpiry && account.resetCredits === active.resetCredits
          ? active.creditExpiry ?? account.creditExpiry : active.creditExpiry,
        replacementID: same && active.state === "reconnect" ? account.replacementID : active.replacementID,
      }
    })
  }

  /** @param {RefreshOptions} [options] */
  async function refresh({ activeOnly = false, includeCreditExpiry = false, force = false, manual, background, cached, signal } = {}) {
    if (disposed) return snapshot
    signal?.throwIfAborted()
    if (!force && pending) {
      if (activeOnly) return snapshot
      if (!signal && latest && !latest.signal && !latest.activeOnly &&
        latest.includeCreditExpiry === includeCreditExpiry) return latest.result
    }
    // A forced badge refresh (e.g. account switched) supersedes an in-flight full read
    // with another full read so the caller always gets a coherent account list.
    if (activeOnly && pending && latest && !latest.activeOnly) {
      activeOnly = false
      includeCreditExpiry ||= latest.includeCreditExpiry
    }
    const job = { activeOnly, includeCreditExpiry, signal, result: Promise.resolve(snapshot) }
    latest = job
    pending = true
    job.result = read()
    const result = await job.result
    signal?.throwIfAborted()
    return result

    async function read() {
      try {
        const result = await request({ activeOnly, includeCreditExpiry, ...(signal ? { signal } : {}),
          ...(manual ? { manual } : {}), ...(background ? { background } : {}), ...(cached ? { cached } : {}) })
        if (!Array.isArray(result.accounts)) throw new Error("Invalid Codex status")
        if (!disposed && !signal?.aborted && latest === job) {
          const active = result.accounts.find(account => account.active)
          const accounts = activeOnly ? applyActive(snapshot.accounts, active, includeCreditExpiry)
            : result.accounts.map(row => {
              if (includeCreditExpiry || row.creditExpiry != null) return row
              const old = snapshot.accounts?.find(a => a.id === row.id && a.identity === row.identity &&
                a.state === row.state && a.resetCredits === row.resetCredits)
              return old?.creditExpiry != null ? { ...row, creditExpiry: old.creditExpiry } : row
            })
          snapshot = {
            active,
            accounts,
            error: activeOnly ? snapshot.error : false,
            refreshAfterMs: result.refreshAfterMs,
          }
          publish(snapshot)
        }
      } catch {
        if (!disposed && !signal?.aborted && latest === job && !activeOnly) {
          snapshot = { ...snapshot, error: true, refreshAfterMs: undefined }
          publish(snapshot)
        }
      } finally {
        if (latest === job) pending = false
      }
      return !disposed && latest !== job && latest ? latest.result : snapshot
    }
  }

  return {
    refresh,
    refreshManual() {
      if (!manualRead) {
        manualRead = refresh({ manual: true, force: true, includeCreditExpiry: true })
          .finally(() => { manualRead = undefined })
      }
      return manualRead
    },
    refreshActivity() {
      // A run can finish while the menu is reading an earlier snapshot.
      if (!activity) {
        activity = (async () => {
          while (pending && latest && !disposed) await latest.result
          return refresh({ background: true })
        })().finally(() => { activity = undefined })
      }
      return activity
    },
    changed(activeOnly = false) {
      if (!pending) return refresh({ activeOnly, cached: true })
    },
    async refreshMenu(force = false) {
      if (!force && pending && latest?.includeCreditExpiry && !latest.activeOnly) return latest.result
      const basic = await refresh({ force })
      if (basic.error || !basic.accounts?.some(account =>
        account.state === "ready" && account.resetCredits > 0 && account.creditExpiry == null)) return basic
      return refresh({ includeCreditExpiry: true })
    },
    refreshBadge: (force = false) => refresh({ activeOnly: true, force }),
    dispose() { disposed = true },
  }
}

/**
 * One timer for overlapping OpenAI runs; a completion during a read queues one final check.
 * @template Timer
 * @param {() => Promise<unknown>} refresh
 * @param {{now: () => number, schedule: (fn: () => Promise<void>, ms: number) => Timer, cancel: (timer: Timer) => void}} clock
 */
function quotaPolling(refresh, clock) {
  const running = new Set()
  /** @type {Timer | undefined} */
  let timer
  let due = 0
  let pending = false
  let finalQueued = false
  let disposed = false

  function clear() {
    if (timer !== undefined) clock.cancel(timer)
    timer = undefined
  }

  function schedule() {
    clear()
    if (!disposed && !pending && running.size) {
      timer = clock.schedule(() => {
        timer = undefined
        return check()
      }, Math.max(0, due - clock.now()))
    }
  }

  async function check() {
    if (disposed || pending) return
    pending = true
    clear()
    due = clock.now() + 60_000
    try { await refresh() } catch { /* Keep the last reading. */ }
    finally {
      pending = false
      if (finalQueued && !disposed) {
        finalQueued = false
        await check()
      } else schedule()
    }
  }

  return {
    start(session) {
      if (disposed || running.has(session)) return
      running.add(session)
      schedule()
    },
    finish(session) {
      if (!running.delete(session)) return
      if (pending) finalQueued = true
      else return check()
    },
    observed(ms = 60_000) {
      due = clock.now() + (Number.isFinite(ms) ? Math.max(1000, ms) : 60_000)
      schedule()
    },
    dispose() {
      disposed = true
      running.clear()
      clear()
    },
  }
}

module.exports = { quotaAccountCache, quotaRefresh, quotaPolling }
