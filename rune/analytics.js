const ui = require("@opencode/ui")
const { pricingModels, estimateNote, tokenPricing, monthView, dayLabel, dayValue, share, formatTokens } = require("./workflows")

const text = (value, size = 14) => ui.text(value, { size, weight: "semibold", shrink: true, truncate: true })
const muted = value => ui.text(value, { size: 12, color: "text-weak", wrap: true, shrink: true })
const row = (children, props = {}) => ui.row({ w: "full", align: "center", justify: "between", ...props }, children)
const column = (children, props = {}) => ui.col({ w: "full", gap: 7, ...props }, children)

const turn = 2 * Math.PI

function ringSlices(model) {
  const slices = model.rows.filter(row => row.tokens > 0)
  let offset = 0
  return slices.map(account => {
    const length = turn * account.tokens / model.total
    // Cap the separator at a fraction of the slice so small contributions stay visible.
    const inset = slices.length === 1 ? 0 : Math.min(0.023, length / 8)
    const start = offset + inset
    offset += length
    return { account, start, end: offset - inset }
  })
}

function ringSvg(slices) {
  const point = angle => `${50 + 43 * Math.sin(angle)} ${50 - 43 * Math.cos(angle)}`
  const arcs = slices.map(({ account: slice, start, end }) => {
    if (slices.length === 1) return `<circle cx="50" cy="50" r="43" stroke="${slice.color}"/>`
    return `<path stroke="${slice.color}" d="M ${point(start)} A 43 43 0 ${end - start > Math.PI ? 1 : 0} 1 ${point(end)}"/>`
  })
  return `<svg xmlns="http://www.w3.org/2000/svg" width="448" height="448" viewBox="0 0 100 100" fill="none" stroke-width="14">${arcs.join("")}</svg>`
}

function accountAt(slices, { nx, ny, inside }) {
  if (!inside) return
  const x = nx - 0.5, y = ny - 0.5
  // The SVG stroke spans radii 36–50. Angles run clockwise from noon.
  const radius = Math.sqrt(x * x + y * y)
  if (radius < 0.36 || radius > 0.5) return
  const angle = (Math.atan2(x, -y) + turn) % turn
  return slices.find(slice => angle >= slice.start && angle < slice.end)?.account
}

function donut(model, size, { image, slices }, active, inspect) {
  const ring = image
    ? ui.surface({ image, pin: { left: 0, top: 0 }, w: size, h: size, placeholder: "#00000000",
        onPointerMove: event => inspect(accountAt(slices, event)) })
    : ui.box({ pin: { left: 0, top: 0 }, w: size, h: size, radius: size, border: "border-base", borderWidth: 4 }, [])
  const total = model.reported ? formatTokens(model.total) : "—"
  const value = active ? (100 * active.tokens / model.total).toFixed(1) + "%" : total
  return column([ring, text(value, size > 100 ? 18 : 13), muted(active ? formatTokens(active.tokens) : "tokens")],
    { key: "usage-donut", w: size, h: size, align: "center", justify: "center", gap: 2,
      onHover: event => { if (!event.entered) inspect(undefined) } })
}

function dashboard(model, width, graphic, pricing, choose, selected, hover, navigate, inspect) {
  const active = graphic.active
  const compact = width < 480
  function chart(account) {
    const values = account ? account.values : model.combined
    const scale = account ? model.maximum : model.peak
    const height = account ? 56 : 84
    const columns = values.map((value, day) => {
      const bars = []
      for (const part of account ? [account] : model.rows) {
        const n = part.values[day]
        if (n) bars.push(ui.box({ w: "76%", h: Math.max(1, height * n / scale), fill: part.color, radius: account ? 2 : 0 }, []))
      }
      if (!bars.length) bars.push(ui.box({ w: "60%", h: 2, fill: value === null ? "surface-3" : "text-weak" }, []))
      return column(bars, {
        key: `day-${day}`, w: `${100 / values.length}%`, h: height, gap: 0, justify: "end", align: "center",
        label: dayValue(model, day, values), opacity: selected == null || selected === day ? 1 : 0.4,
        onHover: event => hover(event.entered ? day : undefined),
      })
    })
    const last = values.length - 1
    return column([row(columns), row((width < 700 ? [0, 14, last] : [0, 7, 14, 21, last]).map(i => muted(dayLabel(model.calendar[i]))))])
  }
  const arrow = (label, symbol, month) => ui.button({ label, text: symbol, size: "small", variant: "ghost",
    disabled: !month, onPress: () => { if (month) navigate(month) } })
  const controls = ui.row({ align: "center", gap: 6 }, [
    arrow("Previous month", "‹", model.previous), text(model.title), arrow("Next month", "›", model.next),
  ])
  const columns = width >= 580
  const left = columns ? "21%" : "36%"
  const middle = columns ? "47%" : "60%"
  const right = "27%"
  const overview = column([
    row([text("All accounts", 15), muted(`Daily avg. ${model.average}`)], { gap: 6, wrap: true }),
    chart(),
  ], { w: columns ? middle : "full" })
  const ring = column([donut(model, compact ? 82 : 108, graphic, active, inspect)], { w: left, align: "center" })
  const summary = column([
    muted("Est. monthly cost"),
    text(model.reported ? pricing.cost(model.total) : "—", 21),
    ui.select({
      key: "estimate-model", label: "Pricing model", maxW: Math.max(110, (width - 40) * (columns ? 0.27 : 0.60)), value: pricing.label,
      options: pricingModels.map(({ label }) => ({ label, value: label })),
      onChange: event => choose(event.value),
    }),
  ], { w: columns ? right : middle, align: "end" })
  const content = [
    row([text("Token usage", 19), controls], { wrap: true }),
    ...(columns ? [row([ring, overview, summary])] : [row([ring, summary]), overview]),
    active ? ui.row({ w: "full", align: "center", gap: 6 }, [
      ui.box({ w: 9, h: 9, radius: 3, fill: active.color }, []),
      ui.text(`${active.label} · ${formatTokens(active.tokens)} tokens · ${share(active.tokens, model.total)} · ${pricing.cost(active.tokens)} estimated`,
        { size: 12, wrap: true, shrink: true }),
    ]) : muted(selected == null ? estimateNote : `${dayValue(model, selected)} · ${pricing.cost(model.combined[selected])} estimated`),
    muted(model.latest ? `Latest report: ${model.latest} · Average over ${model.reported} reported days. Gray marks indicate missing data.` : "No daily reports available."),
    ...(model.stale ? [muted("Some accounts could not refresh. Totals may include cached data or be incomplete.")] : []),
    row([text("Accounts", 16), muted(`Daily tokens · 0M–${formatTokens(model.maximum)}`), muted("Est. cost")], { wrap: true }),
  ]
  const accounts = model.rows.map(account => ({
    account, reported: account.values.some(n => n !== null),
  }))
  accounts.sort((a, b) => b.account.tokens - a.account.tokens || Number(b.reported) - Number(a.reported))
  for (const { account, reported } of accounts) {
    const details = column([
      ui.row({ align: "center", gap: 6, w: "full" }, [ui.box({ w: 9, h: 9, radius: 3, fill: account.color }, []), text(account.label)]),
      text(reported ? formatTokens(account.tokens) : "—", 20),
      muted(selected != null ? dayValue(model, selected, account.values) : reported ? share(account.tokens, model.total) : "No report"),
      ...(account.stale ? [muted("Refresh unavailable")] : []),
    ], { gap: 4, w: columns ? left : "48%" })
    const amount = column([
      text(reported ? pricing.cost(account.tokens) : "—", 16),
      ...(selected != null && account.values[selected] != null ? [muted(`${pricing.cost(account.values[selected])} for day`)] : []),
    ], { w: columns ? right : "48%", align: "end" })
    content.push(ui.divider())
    if (columns) content.push(row([details, column([chart(account)], { w: middle }), amount]))
    else content.push(column([row([details, amount]), chart(account)]))
  }
  if (model.peakIndex >= 0) content.push(ui.divider(), row([muted("Peak day"),
    text(`${dayValue(model, model.peakIndex)} · ${pricing.cost(model.peak)}`)], { wrap: true }))
  return column(content, { pad: compact ? 12 : 20, gap: 12 })
}

module.exports = function analytics(ctx, { scope, rpc, current }) {
  const { Layout, Server, Images, Store } = ctx.services
  const preference = Store.Value("pricing-model", pricingModels[0].label)
  let ring
  function releaseRing() {
    if (ring?.image) Images.Release(ring.image)
    ring = undefined
  }
  function ringFor(model) {
    if (ring?.model !== model) {
      releaseRing()
      const slices = ringSlices(model)
      ring = { model, slices, image: slices.length ? Images.FromSvg(ringSvg(slices)) : null }
    }
    return ring
  }
  const changed = ctx.CreateSignal()
  let timer
  function stop() {
    if (timer) task.cancel(timer)
    timer = undefined
  }
  async function load(target) {
    if (!target || !current(target) || target.loadingHistory) return
    stop()
    target.loadingHistory = true
    try {
      const history = await rpc(target, "history", {})
      if (!current(target)) return
      target.day = undefined
      target.history = history
      target.historyError = false
      target.model = monthView(history, target.month)
      timer = task.delay(history.refreshAfterMs / 1000, () => {
        timer = undefined
        if (current(target) && Layout.PanelState("analytics", target.id) === "visible") return load(target)
      })
    } catch {
      target.historyError = true
    } finally {
      target.loadingHistory = false
      if (current(target)) changed.Fire()
    }
  }
  ctx.AddPanel({
    id: "analytics", title: "Codex Usage", width: 600, mobile: { title: "Codex Usage", order: 90, kind: "menu" },
    onFocus: () => load(scope()),
    onClose() { stop(); releaseRing() },
    render(view, props) {
      const target = scope()
      const version = changed.Version()
      if (!target || target.id !== props.sessionId) return null
      return view.Memo("analytics", JSON.stringify([target.id, target.serverId, target.directory, version, preference.Version(), props.width, view.dark]), () => {
        if (!target.history && !target.historyError && !target.loadingHistory) task.defer(() => load(target))
        const content = []
        if (target.historyError) content.push(row([muted("Could not load token history."), ui.button({ text: "Retry", onPress: () => load(target) })], { pad: 16 }))
        if (target.model?.rows.length) {
          const pricing = tokenPricing(preference.Get(), target.history.today)
          const graphic = ringFor(target.model)
          content.push(dashboard(target.model, props.width, graphic, pricing, value => preference.Set(value), target.day, day => {
            graphic.active = undefined
            target.day = day
            changed.Fire()
          }, month => {
            target.day = undefined
            target.month = month
            target.model = monthView(target.history, month)
            changed.Fire()
          }, account => {
            if (graphic !== ring || graphic.active === account) return
            graphic.active = account
            target.day = undefined
            changed.Fire()
          }))
        } else if (!target.historyError) {
          content.push(column([muted(target.history ? "No saved ChatGPT accounts." : "Loading token history…")], { pad: 16 }))
        }
        return column(content, { h: "full", scrollY: true })
      })
    },
  })
  Server.OnEvent("credential.updated").Connect(event => {
    const target = scope()
    const data = event.data?.integrationID ? event.data : event.data?.data
    if (target && target.serverId === event.serverId && data?.integrationID === "openai" &&
      Layout.PanelState("analytics", target.id) === "visible") return load(target)
  })
  ctx.Disposing.Connect(() => { stop(); releaseRing() })
  return target => {
    Layout.OpenPanel("analytics", { sessionId: target.id })
    return load(target)
  }
}
