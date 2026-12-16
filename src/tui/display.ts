import type { QuotaAccount, ResetWindow } from "../quota/rpc"
import { quotaWindows as windows, remaining as quotaRemaining, resetTime } from "../../rune/quota-display.js"

export { quotaBadge as badge, usageTitle } from "../../rune/quota-display.js"

export function pickerQuota(account: QuotaAccount) {
  const ready = account.state === "ready"
  const { short, weekly, name } = windows(account)
  const percent = (w?: ResetWindow) => {
    const remaining = quotaRemaining(w)
    if (!ready || remaining == null) return "—"
    if (remaining > 0 && remaining < 1) return "<1%"
    if (remaining > 99 && remaining < 100) return ">99%"
    return `${Math.round(remaining)}%`
  }
  return { short: percent(short), weekly: percent(weekly),
    credits: !ready || account.resetCredits == null ? "—" : String(account.resetCredits), window: name }
}

export function filterAccounts(accounts: readonly QuotaAccount[], query: string) {
  const term = query.trim().toLowerCase()
  return accounts.filter(account => account.label.toLowerCase().includes(term))
}

function quotaRow(name: string, w: ResetWindow | undefined, now: number) {
  const remaining = quotaRemaining(w)
  const width = 12
  const cells = remaining == null || remaining <= 0 ? 0 : remaining >= 100 ? width
    : Math.max(1, Math.min(width - 1, Math.round(remaining * width / 100)))
  const time = resetTime(w?.reset, now)
  return { name, remaining: remaining == null ? "Unavailable" : `${remaining}% left`,
    filled: "█".repeat(cells), track: remaining == null ? "" : "░".repeat(width - cells),
    reset: time.state === "unknown" ? (w ? "Reset time unavailable" : undefined)
      : time.state === "pending" ? `Resets in ${time.duration}` : "Reset time passed" }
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
  // Older servers may only send a formatted summary.
  const [subtitle, plan] = !ready ? [account.description] : account.email
    ? [[account.email, account.workspaceName].filter(Boolean).join(" · "), account.plan]
    : (account.summary ?? account.description).split(" · ", 2)
  const title = [account.label, plan && (plan[0].toUpperCase() + plan.slice(1)), account.active && "Active"]
    .filter(Boolean).join(" · ")
  const { short, weekly, name } = windows(account)
  return {
    title, subtitle,
    checked: account.observed ? `${account.stale ? "Stale · " : ""}Last checked ${timestamp(account.observed, now, false)}` : undefined,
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
    "Rename", "Remove",
  ]
}
