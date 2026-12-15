import { Schema } from "effect"
import { usePlugin, usePanel, type PanelProps } from "@opencode/plugin/gui"
import { createEffect, createMemo, createSignal, For, onCleanup, Show } from "solid-js"
import { quotaRpc, type TokenHistory } from "./quota-rpc"
import { monthView, formatTokens, dayValue, dayLabel, share, type MonthView } from "./token-month"
import { pricingModels, estimateNote, tokenPricing } from "./token-pricing"

function donut(view: MonthView) {
  if (!view.total) return "var(--border-base, GrayText)"
  let offset = 0
  const stops = view.rows.filter(r => r.tokens).map(row => {
    const start = offset
    offset += 100 * row.tokens / view.total
    return `${row.color} ${start}% ${offset}%`
  })
  return `conic-gradient(${stops.join(",")})`
}

export function AnalyticsPanel(props: PanelProps) {
  const panel = usePanel()
  const preference = usePlugin().storage.store("pricing-model", {
    schema: Schema.Struct({ model: Schema.String }),
    initial: { model: pricingModels[0].label },
  })
  const [history, setHistory] = createSignal<TokenHistory>()
  const pricing = createMemo(() => tokenPricing(preference.value?.model, history()?.today))
  const [month, setMonth] = createSignal<string>()
  const [hover, setHover] = createSignal<number>()
  const [error, setError] = createSignal(false)
  const [retry, setRetry] = createSignal(0)
  const model = createMemo(() => {
    const data = history()
    return data && monthView(data, month())
  })

  createEffect(() => {
    const server = props.session.server
    setHistory(undefined)
    setMonth(undefined)
    setHover(undefined)
    createEffect(() => {
      retry()
      if (!panel.visible()) return
      const controller = new AbortController()
      const { signal } = controller
      let timer: ReturnType<typeof setTimeout>
      async function load() {
        clearTimeout(timer)
        try {
          const data = await server.client.rpc(quotaRpc).history({}, {
            signal: AbortSignal.any([signal, AbortSignal.timeout(30_000)]),
          }) as TokenHistory
          if (signal.aborted) return
          setHover(undefined)
          setHistory(data)
          setError(false)
          timer = setTimeout(load, data.refreshAfterMs)
        } catch {
          if (!signal.aborted) setError(true)
        }
      }
      void load()
      onCleanup(server.data.on("credential.updated", event => {
        if (event.data.integrationID === "openai") setRetry(n => n + 1)
      }))
      onCleanup(() => {
        clearTimeout(timer)
        controller.abort()
      })
    })
  })

  function navigate(next?: string) {
    setHover(undefined)
    setMonth(next)
  }

  function chart(view: MonthView, account?: MonthView["rows"][number]) {
    const values = account?.values ?? view.combined
    const dayCost = (i: number) => values[i] == null ? "" : " · " + pricing().cost(values[i])
    const scale = account ? view.maximum : view.peak
    const rows = account ? [account] : view.rows
    return <div class="codex-daily">
      <div class="codex-bars" onPointerLeave={() => setHover(undefined)}>
        <For each={view.calendar}>{(_, day) =>
          <div class="codex-bar" title={dayValue(view, day(), values) + dayCost(day())}
            classList={{ dim: hover() != null && hover() !== day() }}
            onPointerEnter={() => setHover(day())}>
            <For each={rows}>{part =>
              <Show when={part.values[day()]}>
                <span style={{ height: `${100 * part.values[day()]! / scale}%`, background: part.color }} />
              </Show>
            }</For>
            <Show when={!values[day()]}>
              <span style={{ height: "2px", background: "currentColor", opacity: values[day()] == null ? .14 : .6 }} />
            </Show>
          </div>
        }</For>
      </div>
      <div class="codex-analytics-line">
        <For each={[0, 7, 14, 21, values.length - 1]}>{i => <small>{dayLabel(view.calendar[i])}</small>}</For>
      </div>
    </div>
  }

  return <section class="codex-analytics" aria-label="Token usage">
    <Show when={error()}><p role="alert">Could not load token history. <button onClick={() => setRetry(n => n + 1)}>Retry</button></p></Show>
    <Show when={model()} keyed fallback={!error() && "Loading token history…"}>{view =>
      <Show when={view.rows.length} fallback="No saved ChatGPT accounts.">
        <div class="codex-analytics-line">
          <strong>Token usage</strong>
          <div>
            <button aria-label="Previous month" disabled={!view.previous} onClick={() => navigate(view.previous)}>‹</button>
            {view.title}
            <button aria-label="Next month" disabled={!view.next} onClick={() => navigate(view.next)}>›</button>
          </div>
        </div>
        <div class="codex-summary">
          <div class="codex-ring" style={{ "--segments": donut(view) }} title={`${formatTokens(view.total)} tokens`}>
            <strong>{view.reported ? formatTokens(view.total) : "—"}</strong><small>tokens</small>
          </div>
          <div>
            <div class="codex-analytics-line">
              <b>All accounts</b>
              <small>Daily avg. {view.average}</small>
            </div>
            {chart(view)}
          </div>
          <div class="codex-price">
            <small>Est. monthly cost</small>
            <strong>{view.reported ? pricing().cost(view.total) : "—"}</strong>
            <select aria-label="Pricing model" disabled={!preference.ready()} value={pricing().label}
              onChange={event => preference.set({ model: event.currentTarget.value })}>
              <For each={pricingModels}>{item => <option value={item.label}>{item.label}</option>}</For>
            </select>
          </div>
        </div>
        <small>{hover() == null ? estimateNote : dayValue(view, hover()!) + " · " + pricing().cost(view.combined[hover()!])}</small>
        <small>{view.latest ? `Latest report: ${view.latest} · Average over ${view.reported} reported days. Gray marks indicate missing data.` : "No daily reports available."}</small>
        <Show when={view.stale}><small>Some accounts could not refresh. Totals may include cached data or be incomplete.</small></Show>
        <div class="codex-analytics-line"><b>Accounts</b><small>Daily tokens · 0M–{formatTokens(view.maximum)}</small><small>Est. cost</small></div>
        <For each={view.rows}>{account => {
          const reported = account.values.some(n => n !== null)
          return <div class="codex-history-row">
            <div>
              <b><i style={{ background: account.color }} />{account.label}</b>
              <strong title={`${formatTokens(account.tokens)} tokens`}>{reported ? formatTokens(account.tokens) : "—"}</strong>
              <small>{hover() != null ? dayValue(view, hover()!, account.values) : reported ? share(account.tokens, view.total) : "No report"}</small>
              <Show when={account.stale}><small>Refresh unavailable</small></Show>
            </div>
            {chart(view, account)}
            <div class="codex-price">
              <b>{reported ? pricing().cost(account.tokens) : "—"}</b>
              <Show when={hover() != null && account.values[hover()!] != null}>
                <small>{pricing().cost(account.values[hover()!])} for day</small>
              </Show>
            </div>
          </div>
        }}</For>
        <Show when={view.peakIndex >= 0}><div class="codex-analytics-line"><small>Peak day</small><b>{dayValue(view, view.peakIndex)} · {pricing().cost(view.peak)}</b></div></Show>
      </Show>
    }</Show>
  </section>
}
