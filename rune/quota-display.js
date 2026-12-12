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
  const window = account.windows.filter(window => remaining(window) !== null).sort((a, b) => a.minutes - b.minutes)[0]
  return window ? `${label} · ${windowDuration(window.minutes)} ${remaining(window)}%` : label
}

function resetTime(reset, now) {
  if (reset == null) return { state: "unknown" }
  const minutes = Math.ceil((reset - now) / 60_000)
  if (minutes <= 0) return { state: "passed" }
  const hours = Math.floor(minutes / 60)
  return { state: "pending", duration: hours >= 24 ? `${Math.floor(hours / 24)}d ${hours % 24}h`
    : hours > 0 ? `${hours}h ${minutes % 60}m` : `${minutes}m` }
}

module.exports = { quotaBadge, quotaWindows, remaining, resetTime }
