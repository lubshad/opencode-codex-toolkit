import type { TokenHistory } from "../quota/rpc"

const palette = ["#158458", "#497ad0", "#9561bb", "#cd7629", "#1596a4", "#cb5274", "#827a30", "#746dec"]
const months = ["January", "February", "March", "April", "May", "June", "July", "August", "September", "October", "November", "December"]

export function formatTokens(n: number) {
  if (n >= 1e15) return (n / 1e15).toFixed(1) + "Q"
  if (n >= 1e12) return (n / 1e12).toFixed(1) + "T"
  if (n >= 1e9) return (n / 1e9).toFixed(1) + "B"
  if (n > 0 && n < 1000) return "<0.001M"
  const digits = n >= 1e6 || n === 0 ? 1 : n >= 100_000 ? 2 : 3
  return (n / 1e6).toFixed(digits) + "M"
}

export function dayLabel(date: string) {
  return months[Number(date.slice(5, 7)) - 1].slice(0, 3) + " " + Number(date.slice(8))
}

export function monthView(history: TokenHistory, requested?: string) {
  const dates = history.accounts.flatMap(a => a.days.map(d => d.date)).sort()
  const current = history.today.slice(0, 7)
  const available = [...new Set([...dates.map(d => d.slice(0, 7)), current])].sort()
  const month = requested && available.includes(requested) ? requested : dates.at(-1)?.slice(0, 7) ?? current
  const index = available.indexOf(month)
  const [year, number] = month.split("-").map(Number)
  const leap = year % 4 === 0 && (year % 100 !== 0 || year % 400 === 0)
  const count = [31, leap ? 29 : 28, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31][number - 1]
  const calendar = Array.from({ length: count }, (_, i) => month + "-" + String(i + 1).padStart(2, "0"))
  const combined: (number | null)[] = calendar.map(() => null)
  let maximum = 0
  const rows = history.accounts.map((account, i) => {
    const values: (number | null)[] = calendar.map(() => null)
    let tokens = 0
    for (const { date, tokens: value } of account.days) {
      if (date.slice(0, 7) !== month) continue
      const day = Number(date.slice(8)) - 1
      values[day] = value
      combined[day] = (combined[day] ?? 0) + value
      tokens += value
      maximum = Math.max(maximum, value)
    }
    return { label: account.label, stale: account.stale, color: palette[i % palette.length], values, tokens }
  })
  const total = rows.reduce((sum, r) => sum + r.tokens, 0)
  const reported = combined.filter(v => v !== null)
  const peak = Math.max(0, ...reported)
  return {
    month, previous: available[index - 1], next: available[index + 1], title: months[number - 1] + " " + year,
    rows, combined, calendar, maximum, total, peak, peakIndex: combined.indexOf(peak),
    average: reported.length ? formatTokens(Math.round(total / reported.length)) : "—",
    reported: reported.length, latest: dates.at(-1), stale: rows.some(row => row.stale),
  }
}

export type MonthView = ReturnType<typeof monthView>

export function dayValue(view: MonthView, day: number, values = view.combined) {
  const value = values[day]
  return dayLabel(view.calendar[day]) + " · " + (value === null ? "No report" : formatTokens(value) + " tokens")
}

export function share(tokens: number, total: number) {
  return total ? (tokens * 100 / total).toFixed(1) + "% of total" : "—"
}
