const weeklyMinutes = 10080

function windowDuration(minutes) {
  return minutes === weeklyMinutes ? "Weekly" : minutes % 60 ? `${minutes}m` : `${minutes / 60}h`
}

function remaining(window) {
  return Number.isFinite(window?.remaining) ? window.remaining : null
}

/** @param {import("../quota-rpc").QuotaAccount} account */
function quotaWindows(account) {
  const short = account.windows.filter(window => window.minutes < weeklyMinutes).sort((a, b) => a.minutes - b.minutes)[0]
  return {
    short,
    weekly: account.windows.find(window => window.minutes === weeklyMinutes),
    name: short ? windowDuration(short.minutes) : "5h",
  }
}

/** @param {import("../quota-rpc").QuotaAccount | undefined} [account] @param {boolean} [compact] */
function quotaBadge(account, compact = false) {
  if (!account) return "Codex Usage"
  const label = compact ? "Codex" : `Codex · ${account.label}`
  if (account.state === "unavailable") return `${label} · Unavailable`
  const window = account.windows.filter(window => remaining(window) !== null).sort((a, b) => a.minutes - b.minutes)[0]
  const badge = window ? `${label} · ${windowDuration(window.minutes)} ${remaining(window)}%` : label
  return account.stale ? `${badge} · Stale` : badge
}

function resetTime(reset, now) {
  if (reset == null) return { state: "unknown" }
  const minutes = Math.ceil((reset - now) / 60_000)
  if (minutes <= 0) return { state: "passed" }
  const hours = Math.floor(minutes / 60)
  return { state: "pending", duration: hours >= 24 ? `${Math.floor(hours / 24)}d ${hours % 24}h`
    : hours > 0 ? `${hours}h ${minutes % 60}m` : `${minutes}m` }
}

/** @param {readonly import("../quota-rpc").QuotaAccount[] | undefined} accounts @param {number} [now] */
function nextReset(accounts, now = Date.now()) {
  if (!accounts || accounts.length < 2) return undefined
  let earliest = Infinity
  for (const account of accounts) {
    if (account.state !== "ready") continue
    for (const window of account.windows ?? []) {
      if (typeof window.reset !== "number" || !Number.isFinite(window.reset)) continue
      if (window.reset < earliest && resetTime(window.reset, now).state === "pending") earliest = window.reset
    }
  }
  if (!Number.isFinite(earliest)) return undefined
  const time = resetTime(earliest, now)
  return time.state === "pending" ? time.duration : undefined
}

/** @param {readonly import("../quota-rpc").QuotaAccount[] | undefined} accounts @param {number} [now] */
function usageTitle(accounts, now = Date.now()) {
  const duration = nextReset(accounts, now)
  return duration ? `Codex Usage (Next reset in ${duration})` : "Codex Usage"
}

module.exports = { quotaBadge, quotaWindows, remaining, resetTime, nextReset, usageTitle }
