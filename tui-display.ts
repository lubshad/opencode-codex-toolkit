import type { QuotaAccount, ResetWindow } from "./quota-rpc"

export function windows(account: QuotaAccount) {
  const short = account.windows.filter(w => w.minutes < 10080).sort((a, b) => a.minutes - b.minutes)[0]
  const weekly = account.windows.find(w => w.minutes === 10080)
  const name = short ? (short.minutes % 60 ? `${short.minutes}m` : `${short.minutes / 60}h`) : "5h"
  return { short, weekly, name }
}

export function badge(account?: QuotaAccount) {
  if (!account) return "Codex Usage"
  const { short, weekly, name } = windows(account)
  const label = `Codex · ${account.label}`
  if (short?.remaining != null) return `${label} · ${name} ${short.remaining}%`
  if (weekly?.remaining != null) return `${label} · Weekly ${weekly.remaining}%`
  return label
}

export function summary(account: QuotaAccount) {
  if (account.state !== "ready") return account.description
  const { short, weekly, name } = windows(account)
  const percent = (w?: ResetWindow) => w?.remaining == null ? "n/a" : `${w.remaining}%`
  return `${name} ${percent(short)} · Week ${percent(weekly)} · ${account.resetCredits ?? "n/a"} reset credit${account.resetCredits === 1 ? "" : "s"}`
}

export function meter(name: string, w?: ResetWindow, now = Date.now()) {
  if (name === "5h" && w?.remaining == null) return "5h: n/a"
  if (!w) return `${name}: unavailable`
  const cells = Math.max(0, Math.min(16, Math.round((w.remaining ?? 0) * 16 / 100)))
  const bar = w.remaining == null ? "remaining unavailable" : `${"█".repeat(cells)}${"░".repeat(16 - cells)} ${w.remaining}% left`
  if (w.reset == null) return `${name}  ${bar}\nReset time unavailable`
  const mins = Math.ceil((w.reset - now) / 60000)
  const duration = mins >= 1440 ? `${Math.floor(mins / 1440)}d ${Math.floor(mins / 60) % 24}h`
    : mins >= 60 ? `${Math.floor(mins / 60)}h ${mins % 60}m` : `${mins}m`
  return `${name}  ${bar}\n${mins > 0 ? `Resets in ${duration}` : "Reset time passed"} · ${new Date(w.reset).toLocaleString()}`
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
