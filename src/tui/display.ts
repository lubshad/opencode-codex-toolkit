import type { QuotaAccount, ResetWindow } from "../quota/rpc"
import { quotaSummary, summaryBadge, quotaBadge, percentage, quotaWindows as windows, remaining as quotaRemaining, resetTime, resetSubtitle } from "../../rune/quota-display.js"

export { quotaBadge as badge }

export function footerBadge(accounts: readonly QuotaAccount[] | undefined) {
  const summary = quotaSummary(accounts)
  return summary ? summaryBadge(summary) : quotaBadge(accounts?.find(account => account.active))
}

export function summaryLines(accounts: readonly QuotaAccount[] | undefined, width: number, height: number) {
  const s = quotaSummary(accounts)
  if (!s || height < 13) return []
  const ready = `${s.ready}/${s.total} ready`
  if (height < 17) return [`${ready} · 5h ${percentage(s.five)} · Weekly ${percentage(s.weekly)}`]
  const meter = (label: string, value: number | null) => {
    const { filled, track } = bar(value)
    return `${label.padEnd(7)}${width >= 34 ? filled + track + " " : ""}${percentage(value).padStart(5)}`
  }
  const lines = [
    `${width >= 46 ? "All accounts · " : ""}${ready} · ${s.exhausted} exhausted`,
    meter("5h", s.five) + (width >= 46 ? ` · ${s.equivalent} full quotas` : ""),
    meter("Weekly", s.weekly),
  ]
  if (width < 46) lines.push(`Full 5h quotas: ${s.equivalent}`)
  if (s.stale || s.unknown) lines.push(`${s.stale} stale · ${s.unknown} unavailable or incomplete`)
  return lines
}

export function usageSubtitle(accounts: readonly QuotaAccount[] | undefined, now = Date.now()) {
  return resetSubtitle(accounts, now, (reset, includeDate) => includeDate
    ? timestamp(reset, now, true)
    : clockTime(new Date(reset)))
}

export function pickerQuota(account: QuotaAccount) {
  const ready = account.state === "ready"
  const { short, weekly, name } = windows(account)
  const percent = (w?: ResetWindow) => percentage(ready ? quotaRemaining(w) : null)
  return { short: percent(short), weekly: percent(weekly),
    credits: !ready || account.resetCredits == null ? "—" : String(account.resetCredits), window: name }
}

export function filterAccounts(accounts: readonly QuotaAccount[], query: string) {
  const term = query.trim().toLowerCase()
  return accounts.filter(account => account.label.toLowerCase().includes(term))
}

function bar(remaining: number | null) {
  const width = 12
  const cells = remaining == null || remaining <= 0 ? 0 : remaining >= 100 ? width
    : Math.max(1, Math.min(width - 1, Math.round(remaining * width / 100)))
  return { filled: "█".repeat(cells), track: remaining == null ? "" : "░".repeat(width - cells) }
}

function quotaRow(name: string, w: ResetWindow | undefined, now: number) {
  const remaining = quotaRemaining(w)
  const time = resetTime(w?.reset, now)
  return { name, remaining: remaining == null ? "Unavailable" : `${remaining}% left`,
    ...bar(remaining),
    reset: time.state === "unknown" ? (w ? "Reset time unavailable" : undefined)
      : time.state === "pending" ? `Resets in ${time.duration}` : "Reset time passed" }
}

function clockTime(date: Date) {
  return date.toLocaleTimeString(undefined, { hour: "numeric", minute: "2-digit" })
}

function timestamp(value: number, now: number, showToday: boolean) {
  const date = new Date(value)
  const today = new Date(now)
  const time = clockTime(date)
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
    ] : a.state === "unavailable" ? ["Retry", "Reconnect"] : ["Reconnect"]),
    ...(a.replacementID ? ["Verify and replace old sign-in"] : []),
    "Rename", "Remove",
  ]
}
