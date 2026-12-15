/** Short-context text rates, USD per million tokens, verified 2026-12-15.
 * https://developers.openai.com/api/docs/pricing/
 * These are comparison scenarios, not the model or token split used by a session.
 */
export const pricingModels = [
  { label: "GPT-6.3 Astra", input: 8, cached: 0.40, output: 40 },
  { label: "GPT-6.3 Astra Fast", input: 16, cached: 0.80, output: 80 },
  { label: "GPT-6.2 Sol", input: 2, cached: 0.10, output: 10 },
  { label: "GPT-6.2 Sol Fast", input: 4, cached: 0.20, output: 20 },
  { label: "GPT-6.2 Sol Ultrafast", input: 6, cached: 0.30, output: 30 },
  { label: "GPT-6.1 Terra", input: 1, cached: 0.05, output: 5 },
  { label: "GPT-6.1 Terra Fast", input: 2, cached: 0.10, output: 10 },
  { label: "GPT-6 Luna", input: 0.10, cached: 0.01, output: 0.50 },
  { label: "GPT-6 Luna Fast", input: 0.20, cached: 0.02, output: 1 },
]

export const estimateNote = "USD estimate · Assumes 80% cached input, 15% uncached input and 5% output."

export function tokenPricing(label?: string, today = "") {
  const model = pricingModels.find(item => item.label === label) ?? pricingModels[0]
  // Promotional Sol Ultrafast pricing ends Feb 28, 2027 (Pacific time).
  const multiplier = model.label === "GPT-6.2 Sol Ultrafast" && today >= "2027-03-01" ? 2 : 1
  const rate = multiplier * (80 * model.cached + 15 * model.input + 5 * model.output) / 100
  function cost(tokens: number | null) {
    if (tokens == null) return "—"
    const cents = Math.round(tokens * rate / 10_000)
    if (tokens > 0 && !cents) return "<$0.01"
    const dollars = Math.floor(cents / 100).toString().replace(/\B(?=(\d{3})+(?!\d))/g, ",")
    return `$${dollars}.${String(cents % 100).padStart(2, "0")}`
  }
  return { label: model.label, cost }
}
