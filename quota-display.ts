import type { QuotaAccount } from "./quota-rpc"

export function quotaBadge(account?: QuotaAccount) {
  if (!account) return "Codex Usage"
  const label = `Codex · ${account.label}`
  const window = account.windows.filter(w => w.remaining != null).sort((a, b) => a.minutes - b.minutes)[0]
  if (!window) return label
  const duration = window.minutes === 10080 ? "Weekly" : window.minutes % 60 ? `${window.minutes}m` : `${window.minutes / 60}h`
  return `${label} · ${duration} ${window.remaining}%`
}

// Active-only polls cannot discover other accounts or fetch optional credit details.
// Carry only those fields, and only while their subject still matches.
export function activeSnapshot(previous: QuotaAccount, updated: QuotaAccount, includesExpiry: boolean): QuotaAccount {
  const same = previous.id === updated.id && previous.identity === updated.identity && previous.state === updated.state
  return {
    ...updated,
    creditExpiry: same && !includesExpiry && previous.resetCredits === updated.resetCredits
      ? updated.creditExpiry ?? previous.creditExpiry : updated.creditExpiry,
    replacementID: same && updated.state === "reconnect" ? previous.replacementID : updated.replacementID,
  }
}
