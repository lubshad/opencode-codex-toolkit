import type { QuotaAccount, ResetWindow } from "./quota-rpc"

export function windows(account: QuotaAccount) {
  const short = account.windows.filter(w => w.minutes < 10080).sort((a, b) => a.minutes - b.minutes)[0]
  const weekly = account.windows.find(w => w.minutes === 10080)
  const name = short ? (short.minutes % 60 ? `${short.minutes}m` : `${short.minutes / 60}h`) : "5h"
  return { short, weekly, name }
}

export { quotaBadge as badge } from "./quota-display"

export function pickerQuota(account: QuotaAccount) {
  const ready = account.state === "ready"
  const { short, weekly, name } = windows(account)
  const percent = (w?: ResetWindow) => {
    if (!ready || w?.remaining == null) return "—"
    if (w.remaining > 0 && w.remaining < 1) return "<1%"
    if (w.remaining > 99 && w.remaining < 100) return ">99%"
    return `${Math.round(w.remaining)}%`
  }
  return { short: percent(short), weekly: percent(weekly),
    credits: !ready || account.resetCredits == null ? "—" : String(account.resetCredits), window: name }
}

export function filterAccounts(accounts: readonly QuotaAccount[], query: string) {
  const term = query.trim().toLowerCase()
  return accounts.filter(account => account.label.toLowerCase().includes(term))
}

function quotaRow(name: string, w: ResetWindow | undefined, now: number) {
  const remaining = w?.remaining
  const width = 12
  const cells = remaining == null || remaining <= 0 ? 0 : remaining >= 100 ? width
    : Math.max(1, Math.min(width - 1, Math.round(remaining * width / 100)))
  const mins = w?.reset == null ? undefined : Math.ceil((w.reset - now) / 60000)
  const duration = mins == null ? undefined
    : mins >= 1440 ? `${Math.floor(mins / 1440)}d ${Math.floor(mins / 60) % 24}h`
    : mins >= 60 ? `${Math.floor(mins / 60)}h ${mins % 60}m` : `${mins}m`
  return { name, remaining: remaining == null ? "Unavailable" : `${remaining}% left`,
    filled: "█".repeat(cells), track: remaining == null ? "" : "░".repeat(width - cells),
    reset: mins == null ? (w ? "Reset time unavailable" : undefined)
      : mins > 0 ? `Resets in ${duration}` : "Reset time passed" }
}

function timestamp(value: number, now: number, showToday: boolean) {
  const date = new Date(value)
  const today = new Date(now)
  const time = date.toLocaleTimeString(undefined, { hour: "numeric", minute: "2-digit" })
  if (!showToday && date.toDateString() === today.toDateString()) return time
  const day = date.toLocaleDateString(undefined, {
    month: "short", day: "numeric", ...(date.getFullYear() !== today.getFullYear() ? { year: "numeric" } : {}),
  })
  return `${day}, ${time}`
}

export function accountDetails(account: QuotaAccount, now = Date.now()) {
  const ready = account.state === "ready"
  // The quota summary is formatted by readUsage as "email · plan", with the plan optional.
  const [subtitle, plan] = ready ? (account.summary ?? account.description).split(" · ", 2) : [account.description]
  const title = [account.label, plan && (plan[0].toUpperCase() + plan.slice(1)), account.active && "Active"]
    .filter(Boolean).join(" · ")
  const { short, weekly, name } = windows(account)
  return {
    title, subtitle,
    checked: account.observed ? `Last checked ${timestamp(account.observed, now, false)}` : undefined,
    quota: ready ? [quotaRow(name, short, now), quotaRow("Weekly", weekly, now)] : [],
    credits: ready ? `Reset credits: ${account.resetCredits ?? "unavailable"}` : undefined,
    expiry: ready && account.creditExpiry ? `Next expires ${timestamp(account.creditExpiry, now, true)}` : undefined,
  }
}

export function actions(a: QuotaAccount) {
  return [
    ...(a.state === "ready" ? [
      ...(!a.active ? ["Switch to this account"] : []), "Export account",
      ...((a.resetCredits ?? 0) > 0 ? ["Use a reset credit"] : []),
    ] : ["Reconnect"]),
    ...(a.replacementID ? ["Verify and replace old sign-in"] : []),
  ]
}
