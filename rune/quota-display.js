const weeklyMinutes = 10080

function windowDuration(minutes) {
  return minutes === weeklyMinutes ? "Weekly" : minutes % 60 ? `${minutes}m` : `${minutes / 60}h`
}

function remaining(window) {
  return Number.isFinite(window?.remaining) ? window.remaining : null
}

/** @param {import("../src/quota/rpc").QuotaAccount} account */
function quotaWindows(account) {
  const short = account.windows.filter(window => window.minutes < weeklyMinutes).sort((a, b) => a.minutes - b.minutes)[0]
  return {
    short,
    weekly: account.windows.find(window => window.minutes === weeklyMinutes),
    name: short ? windowDuration(short.minutes) : "5h",
  }
}

function quotaColor(percent, scheme = "dark") {
  if (!Number.isFinite(percent)) return undefined
  const light = scheme === "light"
  if (percent < 10) return light ? "#ba2c36" : "#ef6666"
  if (percent < 25) return light ? "#905800" : "#e5ac45"
  return light ? "#14713d" : "#6bd68b"
}

function badgeWindow(account) {
  if (!account || account.state === "unavailable") return undefined
  return account.windows.filter(window => remaining(window) !== null).sort((a, b) => a.minutes - b.minutes)[0]
}

function badgeColor(summary, account, scheme = "dark") {
  return quotaColor(summary ? summary.five ?? summary.weekly : remaining(badgeWindow(account)), scheme)
}

/** @param {import("../src/quota/rpc").QuotaAccount | undefined} [account] @param {boolean} [compact] */
function quotaBadge(account, compact = false) {
  if (!account) return "Codex Usage"
  const label = compact ? "Codex" : `Codex · ${account.label}`
  if (account.state === "unavailable") return `${label} · Unavailable`
  const window = badgeWindow(account)
  const badge = window ? `${label} · ${windowDuration(window.minutes)} ${remaining(window)}%` : label
  return account.stale ? `${badge} · Stale` : badge
}

/** @param {readonly import("../src/quota/rpc").QuotaAccount[] | undefined} accounts */
function quotaSummary(accounts) {
  if (!accounts || accounts.length < 2) return undefined
  let ready = 0, exhausted = 0, stale = 0
  let usable = 0, weeklyTotal = 0, weeklyCount = 0
  for (const account of accounts) {
    if (account.stale) {
      stale++
      continue
    }
    if (account.state !== "ready") continue
    const five = remaining(account.windows.find(w => w.minutes === 300))
    const weekly = remaining(account.windows.find(w => w.minutes === weeklyMinutes))
    if (weekly !== null) {
      weeklyTotal += weekly
      weeklyCount++
    }
    // A single exhausted window blocks the account even if the other reading is missing.
    if (weekly === 0 || five === 0) exhausted++
    else if (five !== null && weekly !== null) {
      ready++
      usable += five
    }
  }
  const known = ready + exhausted
  return {
    total: accounts.length, ready, exhausted, stale, unknown: accounts.length - known - stale,
    five: known ? usable / known : null,
    weekly: weeklyCount ? weeklyTotal / weeklyCount : null,
    equivalent: !known ? "—" : usable > 0 && usable < 5 ? "<0.1" : (usable / 100).toFixed(1),
  }
}

function percentage(value) {
  if (value === null) return "—"
  if (value > 0 && value < 1) return "<1%"
  if (value > 99 && value < 100) return ">99%"
  return `${Math.round(value)}%`
}

function summaryBadge(summary, compact = false) {
  const { five, weekly, ready, total, unknown, stale } = summary
  const quota = five !== null ? `5h ${percentage(five)}` : weekly !== null ? `Weekly ${percentage(weekly)}` : "Unavailable"
  const status = `${ready}/${total} ready`
  return `Codex · ${quota}${compact ? "" : ` · ${status}`}${unknown || stale ? " · Partial" : ""}`
}

function resetTime(reset, now) {
  if (reset == null) return { state: "unknown" }
  const minutes = Math.ceil((reset - now) / 60_000)
  if (minutes <= 0) return { state: "passed" }
  const hours = Math.floor(minutes / 60)
  return { state: "pending", duration: hours >= 24 ? `${Math.floor(hours / 24)}d ${hours % 24}h`
    : hours > 0 ? `${hours}h ${minutes % 60}m` : `${minutes}m` }
}

/** @param {readonly import("../src/quota/rpc").QuotaAccount[] | undefined} accounts @param {number} [now] @param {number} [minutes] */
function nextReset(accounts, now = Date.now(), minutes) {
  if (!accounts || accounts.length < 2) return undefined
  let earliest = Infinity, count = 0
  for (const account of accounts) {
    if (account.state !== "ready" || account.stale) continue
    let next = Infinity
    let blockedUntil = now
    for (const window of account.windows ?? []) {
      const reset = Number.isFinite(window.reset) ? window.reset : Infinity
      if (reset > now && (minutes == null || window.minutes === minutes)) next = Math.min(next, reset)
      // A reset only helps once every exhausted window has cleared.
      if (remaining(window) === 0) blockedUntil = Math.max(blockedUntil, reset)
    }
    // Skip unusable 5h resets without relabeling a later weekly reset as 5h.
    if (minutes === 300 && next < blockedUntil) continue
    const candidate = minutes == null ? Math.max(next, blockedUntil) : next
    if (!Number.isFinite(candidate)) continue
    // Group resets by the clock minute displayed in the picker.
    const minute = Math.floor(candidate / 60_000)
    const first = Math.floor(earliest / 60_000)
    if (minute < first) count = 1
    else if (minute === first) count++
    earliest = Math.min(earliest, candidate)
  }
  return Number.isFinite(earliest) ? { reset: earliest, count } : undefined
}

/**
 * @param {readonly import("../src/quota/rpc").QuotaAccount[] | undefined} accounts
 * @param {number} now
 * @param {(reset: number, includeDate: boolean) => string} format
 * @param {number} [minutes]
 */
function resetSubtitle(accounts, now, format, minutes) {
  const next = nextReset(accounts, now, minutes)
  if (!next) return undefined
  const { reset, count } = next
  const time = resetTime(reset, now)
  if (time.state !== "pending") return undefined
  const label = minutes == null ? "Next" : windowDuration(minutes)
  return `${label} reset in ${time.duration} · ${format(reset, reset - now >= 86_400_000)} · ${count} account${count === 1 ? "" : "s"}`
}

module.exports = { quotaColor, badgeColor, quotaSummary, summaryBadge, percentage, quotaBadge, quotaWindows, remaining, resetTime, resetSubtitle }
