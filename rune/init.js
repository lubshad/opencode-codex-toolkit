const plugin = require("@opencode/plugin")
const ui = require("@opencode/ui")
const { quotaColor, badgeColor, quotaSummary, summaryBadge, percentage, quotaBadge, quotaWindows, remaining, resetTime, resetSubtitle } = require("./quota-display")
const { quotaAccountCache, quotaRefresh, quotaPolling } = require("./quota-refresh")
const { resetCreditAttempts, accountExportError } = require("./workflows")

const rpcID = "opencode-codex-toolkit.quota"
const title = "Codex Usage"
const badgeKey = "codex-toolkit-usage-badge"
// Rune supports well-known symbols but cannot create new ones.
const usageMenu = {}
const muted = { size: 11, color: "text-weak", wrap: true }
const outcomes = {
  reset: "Codex limits reset.",
  nothingToReset: "Nothing to reset.",
  noCredit: "No reset credit available.",
  alreadyRedeemed: "Reset credit already redeemed.",
}

function resetLabel(reset, now) {
  const time = resetTime(reset, now)
  if (time.state === "unknown") return "Reset time unavailable"
  if (time.state === "passed") return "Reset time passed · awaiting update"
  return `Resets in ${time.duration}`
}

function usageMeter(name, percent, label, scheme) {
  const color = quotaColor(percent, scheme)
  return ui.col({ w: "full", gap: 3 }, [
    ui.row({ w: "full", justify: "between", gap: 8 }, [
      ui.text(name, { size: 13, weight: "semibold" }),
      ui.text(label, { size: 13, color }),
    ]),
    ...(percent !== null ? [ui.row({ w: "full", h: 8, fill: "surface-3" }, [
      ui.box({ w: `${Math.max(0, Math.min(100, percent))}%`, h: 8, fill: color }, []),
    ])] : []),
  ])
}

function ringSvg(percent, color) {
  const circle = '<circle cx="50" cy="50" r="45"'
  let arc = ""
  if (percent >= 100) arc = `${circle} stroke="${color}"/>`
  else if (percent > 0) {
    const angle = percent * Math.PI / 50
    const x = 50 + 45 * Math.sin(angle), y = 50 - 45 * Math.cos(angle)
    arc = `<path stroke="${color}" d="M 50 5 A 45 45 0 ${percent > 50 ? 1 : 0} 1 ${x} ${y}"/>`
  }
  return `<svg xmlns="http://www.w3.org/2000/svg" width="304" height="304" viewBox="0 0 100 100" fill="none" stroke-width="9">${circle} stroke="#888888" stroke-opacity="0.28"/>${arc}</svg>`
}

function quotaRings(images) {
  const cache = new Map()
  function chart(name, percent, scheme) {
    const color = quotaColor(percent, scheme)
    let entry = cache.get(name)
    if (!entry || entry.percent !== percent || entry.color !== color) {
      if (entry?.image) images.Release(entry.image)
      entry = { percent, color, image: images.FromSvg(ringSvg(percent, color)) }
      cache.set(name, entry)
    }
    const size = 76
    const pin = { left: 0, top: 0 }
    return ui.col({ align: "center", grow: 1, gap: 7 }, [
      ui.text(name, { size: 13, weight: "semibold" }),
      ui.col({ w: size, h: size, align: "center", justify: "center" }, [
        entry.image
          ? ui.surface({ image: entry.image, pin, w: size, h: size, placeholder: "#00000000" })
          : ui.box({ pin, w: size, h: size, radius: size, border: "border-base", borderWidth: 5 }, []),
        ui.text(percentage(percent), { size: 16, weight: "semibold", color }),
      ]),
    ])
  }
  function dispose() {
    for (const entry of cache.values()) if (entry.image) images.Release(entry.image)
    cache.clear()
  }
  return { chart, dispose }
}

function summarySection(summary, subtitles, rings, scheme) {
  const { ready, total, exhausted, stale, unknown, five, weekly, equivalent } = summary
  const counts = [`${ready} of ${total} accounts ready`]
  if (exhausted) counts.push(`${exhausted} exhausted`)
  if (stale) counts.push(`${stale} stale`)
  if (unknown) counts.push(`${unknown} unavailable or incomplete`)
  const capacity = five === null ? "" : `${equivalent} full 5h ${equivalent === "1.0" ? "quota" : "quotas"} remaining`
  return ui.col({ w: "full", align: "center", gap: 9 }, [
    ui.row({ w: "full", gap: 12 }, [
      rings.chart("5h remaining", five, scheme),
      rings.chart("Weekly remaining", weekly, scheme),
    ]),
    ...(capacity ? [ui.text(capacity, { size: 13, weight: "semibold" })] : []),
    ui.text(counts.join(" · "), { size: 13, wrap: true }),
    ...subtitles.map(text => ui.text(text, { ...muted, size: 12, wrap: true })),
  ])
}

function usageWindow(name, window, i18n, now, scheme) {
  const percent = remaining(window)
  return ui.col({ w: "full", gap: 3 }, [
    usageMeter(name, percent, percent === null ? "Remaining unavailable" : `${percent}% remaining`, scheme),
    ui.text(resetLabel(window.reset, now), { size: 13 }),
    ...(window.reset == null ? [] : [ui.text(`Reset at ${i18n.Date(window.reset, "dateTime")}`, muted)]),
  ])
}

module.exports = plugin.defineWindow(ctx => {
  const { Sessions, Server, Popover, Dialog, Layout, System, I18n, Toast } = ctx.services
  const changed = ctx.CreateSignal()
  const redeemCredit = resetCreditAttempts(new Map(), () => System.RandomId())
  let scheme = ctx.services.Theme.Current().scheme
  ctx.services.Theme.Changed.Connect(theme => {
    scheme = theme.scheme
    changed.Fire()
  })
  const rings = quotaRings(ctx.services.Images)
  const accountCache = quotaAccountCache()
  let scope
  let disposed = false

  async function rpc(target, method, input) {
    const result = await Server.RpcAsync(rpcID, method, input, {
      server: target.serverId, directory: target.directory, timeout: 30,
    })
    if (!result.ok && (method === "exportAccount" || method === "exportAccounts")) {
      throw accountExportError(result.json)
    }
    if (!result.ok || result.json?.output == null) throw new Error("Codex RPC unavailable")
    return result.json.output
  }

  function current(target) {
    return !disposed && scope === target
  }

  async function refresh(target, { includeCreditExpiry = Popover.IsOpen("usage"), force = false } = {}) {
    if (!target || !current(target) || !Server.IsLive()) return
    await target.quotas.refresh({ includeCreditExpiry, force })
  }

  const { connect, replace, rename, remove, transfer, selectExport, close } = require("./accounts")(ctx, { current, rpc, refresh, changed })

  const expand = require("./analytics")(ctx, { scope: () => scope, current, rpc })

  function route() {
    const session = Sessions.Routed()
    if (session && scope?.id === session.id && scope.serverId === session.serverId &&
      scope.directory === session.directory) return
    close()
    scope?.runs.dispose()
    scope?.quotas.dispose()
    if (Popover.IsOpen("usage")) Popover.Close()
    scope = session && {
      id: session.id, serverId: session.serverId, directory: session.directory,
      error: false,
    }
    const target = scope
    if (!target) {
      changed.Fire()
      return
    }
    const key = JSON.stringify([target.serverId, target.directory])
    target.accounts = accountCache.get(key)
    target.active = accountCache.getActive(target.serverId)
    target.runs = quotaPolling(() => {
      if (current(target) && Server.IsLive()) return target.quotas.refreshActivity()
    }, {
      now: () => System.Now(), schedule: (fn, ms) => task.delay(ms / 1000, fn), cancel: timer => task.cancel(timer),
    })
    target.quotas = quotaRefresh(options => rpc(target, "status", options), snapshot => {
      target.active = snapshot.active
      target.accounts = snapshot.accounts
      if (!snapshot.accounts?.includes(target.retryFailed)) target.retryFailed = undefined
      target.error = snapshot.error
      if (!snapshot.error) {
        accountCache.setActive(target.serverId, snapshot.active)
        if (snapshot.accounts) accountCache.set(key, snapshot.accounts)
      }
      target.runs.observed(snapshot.refreshAfterMs)
      changed.Fire()
    }, { accounts: target.accounts, active: target.active })
    changed.Fire()
    if (Server.IsLive() && session.busy && session.providerId === "openai") {
      target.runs.observed(1000)
      target.runs.start(target.id)
    }
    task.spawn(() => refresh(target, { includeCreditExpiry: false }))
  }

  function showPopover() {
    if (scope) setMenu(scope)
    // Rune replaces the session header with the location bar in its narrow shell.
    const narrow = Layout.Narrow()
    Popover.Open({
      id: "usage", anchorKey: narrow ? "narrow-location" : badgeKey, triggerKey: narrow ? undefined : badgeKey,
      side: "bottom", align: "end", gap: 6,
    })
  }

  function open(target = scope) {
    if (!target || !current(target)) return
    showPopover()
    if (Server.IsLive()) return target.quotas.refreshMenu()
  }

  function toggle(target) {
    if (!current(target)) return
    if (Popover.IsOpen("usage")) return Popover.Close()
    return open(target)
  }

  function setMenu(target, id) {
    if (current(target) && target.openMenu !== id) {
      target.openMenu = id
      changed.Fire()
    }
  }

  async function act(target, account, redeem) {
    if (!current(target) || target.pending || target.error || !Server.CanWrite() ||
      !target.accounts?.some(row => row.id === account.id && row.identity === account.identity && row.state === "ready")) return
    target.pending = true
    changed.Fire()
    try {
      if (redeem) {
        Popover.Close()
        const confirmed = await Dialog.ConfirmAsync({
          title: "Use a reset credit?",
          body: `Use 1 reset credit to reset Codex limits for ${account.label} now?`,
          confirmLabel: "Use 1 credit", destructive: true,
        })
        if (current(target) && !Dialog.AnyOpen()) showPopover()
        if (!confirmed || !current(target) || !Server.CanWrite()) return
        const outcome = await redeemCredit(target.serverId, account, request => rpc(target, "redeem", request))
        if (current(target)) Toast.Info(outcomes[outcome])
      } else {
        await rpc(target, "switchAccount", { id: account.id })
        if (current(target)) {
          if (Popover.IsOpen("usage")) Popover.Close()
          Toast.Success(`Switched to ${account.label}`)
        }
      }
    } catch {
      if (current(target)) Toast.Error(redeem
        ? "Could not confirm the reset. Check the refreshed limits before retrying."
        : "Could not switch accounts. Try again.")
    } finally {
      try {
        const open = Popover.IsOpen("usage")
        await refresh(target, { includeCreditExpiry: open, force: true })
      } finally {
        target.pending = false
        if (current(target)) changed.Fire()
      }
    }
  }

  ctx.AddSlot({
    id: "badge", at: "session.header", order: 9,
    render(view, props) {
      if (!props.active) return null
      const session = Sessions.Routed()
      if (!session || session.id !== props.sessionId) return null
      // The new header can render before RoutedChanged installs its scope.
      const target = scope?.id === session.id && scope.serverId === session.serverId &&
        scope.directory === session.directory ? scope : undefined
      const active = target ? target.active : accountCache.getActive(session.serverId)
      const expanded = Popover.IsOpen("usage")
      const version = JSON.stringify([session.serverId, session.id, changed.Version(), !!props.compact, expanded])
      return view.Memo(badgeKey, version, () => {
        const rows = target ? target.accounts : accountCache.get(JSON.stringify([session.serverId, session.directory]))
        const summary = quotaSummary(rows)
        const text = summary ? summaryBadge(summary, props.compact) : quotaBadge(active, props.compact)
        // Rune assigns the slot root its own key; keep the anchor on a child.
        return ui.row({ shrink: true }, [ui.row({
          key: badgeKey, label: `Show Codex usage: ${summary ? summaryBadge(summary) : quotaBadge(active)}`, role: "button", focusable: true,
          h: 26, px: 6, gap: 4, align: "center", maxW: 300, shrink: true, radius: 4,
          fill: expanded ? "surface-hover" : undefined, hover: "surface-hover", onPress: () => {
            if (scope?.id === session.id && scope.serverId === session.serverId && scope.directory === session.directory)
              return toggle(scope)
          },
        }, [ui.text(text, { size: 13, color: badgeColor(summary, active, scheme), truncate: true, shrink: true }), ui.text("▾", { size: 10 })])])
      })
    },
  })
  ctx.AddCommand({ id: "usage", title, slash: { name: "codex" }, enabled: () => !!Sessions.Routed(), run: () => open() })
  ctx.AddPopover({
    id: "usage", title, width: 400,
    render(view) {
      const target = scope
      if (!target) return null
      const live = Server.IsLive()
      const writable = Server.CanWrite()
      return view.Memo("codex-usage-body", `${changed.Version()}:${live}:${writable}:${I18n.Locale().id}`, () => {
        const busy = !live || !writable || !!target.pending
        const actionsDisabled = busy || target.error
        const empty = live && target.accounts?.length === 0
        const usageMenuOpen = !empty && target.openMenu === usageMenu
        const exportable = live && !target.error
          ? (target.accounts ?? []).filter(account => account.exportable) : []
        const option = (menu, text, run, disabled = actionsDisabled) => ui.row({
          w: "full", h: 26, px: 8, align: "center", label: text, role: "button", focusable: true,
          radius: 4, hover: "surface-hover", disabled,
          onPress: () => {
            if (disabled || !current(target) || !Popover.IsOpen("usage") || target.openMenu !== menu) return
            setMenu(target)
            return run()
          },
        }, [ui.text(text, { size: 13, color: disabled ? "text-weak" : undefined })])
        const dropdown = (key, items) => ui.col({
          key, pin: { right: 0, top: 28 },
          w: 172, pad: 4, border: "border-base", radius: 6, fill: "surface-1",
          shadow: "floating", raise: true, onPress: () => {},
        }, items)
        const now = System.Now()
        const retryButton = (id = "", label = "Codex") => ui.button({
          text: target.retrying === id ? "Retrying…" : "Retry", size: "small",
          disabled: !live || !!target.pending || target.retrying !== undefined,
          onPress: async () => {
            if (!current(target) || !Server.IsLive() || target.pending || target.retrying !== undefined) return
            target.retrying = id
            target.retryFailed = undefined
            changed.Fire()
            try {
              Toast.Info(`Checking ${label}…`)
              const result = await target.quotas.refreshManual()
              if (!current(target)) return
              const row = result.accounts?.find(account => account.id === id)
              if (result.error) Toast.Error(`${label}: could not refresh limits. Please retry.`)
              else if (id && !row) Toast.Error(`${label}: account no longer listed.`)
              else if (row && row.state !== "ready") {
                target.retryFailed = row
                Toast.Error(`${label}: ${row.description || "Could not refresh limits."}`)
              } else Toast.Success(`${label}: limits refreshed.`)
            } finally {
              target.retrying = undefined
              if (current(target)) changed.Fire()
            }
          },
        })
        const children = [
          ui.row({ w: "full", justify: "between", align: "center", gap: 6, raise: usageMenuOpen }, [
            ui.text(title, { size: 14, weight: "semibold" }),
            ...(!empty ? [ui.row({ align: "center", raise: usageMenuOpen }, [
              ui.button({ key: "codex-expand", text: "↗", label: "Open token usage sidebar", size: "small",
                variant: "ghost", onPress: () => {
                  if (!current(target)) return
                  Popover.Close()
                  return expand(target)
                } }),
              ui.button({ key: "codex-usage-menu", text: "⋯", label: "Codex Usage actions", size: "small",
                variant: "ghost", pressed: usageMenuOpen,
                onPress: () => setMenu(target, usageMenuOpen ? undefined : usageMenu) }),
              ...(usageMenuOpen ? [dropdown("codex-usage-dropdown", [
                option(usageMenu, "Add account", () => connect(target), busy),
                option(usageMenu, "Import accounts", () => transfer(target), busy),
                option(usageMenu, "Export all", () => selectExport(target, exportable), busy || !exportable.length),
              ])] : []),
            ])] : []),
          ]),
        ]
        const totals = quotaSummary(target.accounts)
        if (totals) {
          const format = (reset, includeDate) => I18n.Date(reset, includeDate ? "dateTime" : "time")
          const subtitles = [300, 10080].map(minutes => resetSubtitle(target.accounts, now, format, minutes)).filter(Boolean)
          children.push(summarySection(totals, subtitles, rings, scheme))
        }
        if (!live) {
          children.push(ui.text(target.accounts
            ? "Server disconnected. Showing last checked values."
            : "Connect to an OpenCode server to see Codex limits.", muted))
        }
        if (empty) {
          children.push(ui.text("No saved ChatGPT accounts", { color: "text-weak" }))
          children.push(ui.row({ gap: 8, wrap: true }, [
            ui.button({ text: "Add account", disabled: busy, onPress: () => connect(target) }),
            ui.button({ text: "Import accounts", disabled: busy, onPress: () => transfer(target) }),
          ]))
        } else if (live && !target.accounts && !target.error) {
          children.push(ui.text("Loading Codex limits…", { color: "text-weak" }))
        }
        for (const account of target.accounts ?? []) {
          const ready = account.state === "ready"
          const expanded = target.openMenu === account.id
          const menuKey = `codex-toolkit-account-menu-${account.id}`
          const observed = account.observed ?? account.windows[0]?.observed
          const summary = target.retryFailed === account
            ? `Retry failed. ${account.description}`
            : account.summary ?? account.description
          const { short, weekly, name } = quotaWindows(account)
          const details = [
            ui.divider(),
            ui.row({ w: "full", justify: "between", align: "center", wrap: true, gap: 6, raise: expanded }, [
              ui.row({ gap: 8, align: "center", shrink: true }, [
                ui.text(account.label, { size: 13, weight: "semibold", wrap: true, shrink: true }),
                ...(account.active ? [ui.box({ px: 6, py: 1, border: "border-weak", radius: 8 }, [ui.text("Active", muted)])] : []),
              ]),
              ui.row({ align: "center", justify: "end", grow: 1, gap: 4, raise: expanded }, [
                ...(observed == null ? [] : [ui.text(`${account.stale ? "Stale · " : ""}Last checked ${I18n.Date(observed, "time")}`, {
                  ...muted, help: I18n.Date(observed, "dateTime"),
                })]),
                ui.button({ key: menuKey, text: "⋯", label: `Actions for ${account.label}`, size: "small",
                  variant: "ghost", pressed: expanded,
                  onPress: () => setMenu(target, target.openMenu === account.id ? undefined : account.id) }),
                // Keep the dropdown in the same overlay as its trigger so the panel can dismiss it.
                ...(expanded ? [dropdown(`codex-toolkit-account-dropdown-${account.id}`, [
                  ...(ready && !account.active ? [option(account.id, "Switch to this account", () => act(target, account, false))] : []),
                  ...(ready ? [option(account.id, "Export account", () => transfer(target, account))] : []),
                  option(account.id, "Rename", () => rename(target, account)),
                  option(account.id, "Remove", () => remove(target, account)),
                ])] : []),
              ]),
            ]),
            ...(summary ? [ui.text(summary, muted)] : []),
          ]
          if (ready) {
            if (short) details.push(usageWindow(`${name} window`, short, I18n, now, scheme))
            details.push(weekly ? usageWindow("Weekly", weekly, I18n, now, scheme) : ui.text("Weekly limit unavailable", muted))
            details.push(ui.row({ w: "full", justify: "between", align: "center", wrap: true, gap: 6, mt: 4 }, [
              ui.text(`Reset credits: ${account.resetCredits ?? "N/A"}`, { size: 13 }),
              ...(account.resetCredits > 0 ? [ui.button({
                text: "Use a reset credit", size: "small", disabled: actionsDisabled, onPress: () => act(target, account, true),
              })] : []),
            ]))
            if (account.creditExpiry != null) details.push(ui.text(`Next credit expires: ${I18n.Date(account.creditExpiry, "dateTime")}`, muted))
          } else {
            details.push(ui.row({ gap: 6, wrap: true }, [
              ...(account.state === "unavailable" ? [retryButton(account.id, account.label)] : []),
              ui.button({ text: "Reconnect", size: "small", disabled: actionsDisabled, onPress: () => connect(target, account) }),
              ...(account.replacementID ? [ui.button({ text: "Verify and replace old sign-in", size: "small", disabled: actionsDisabled,
                onPress: () => replace(target, account) })] : []),
            ]))
          }
          children.push(ui.col({ key: `codex-account-${account.id}`, w: "full", gap: 8, raise: expanded }, details))
        }
        if (live && target.error) {
          children.push(ui.text(target.accounts
            ? "Could not refresh Codex limits. Showing last checked values."
            : "Codex limits unavailable. Check that the toolkit server plugin is installed.", muted))
          if (!target.accounts?.some(account => account.state === "unavailable")) {
            children.push(ui.row({}, [retryButton()]))
          }
        }
        return ui.col({ w: 400, maxH: 560, shrink: true, scrollY: true,
          fill: "surface-1", border: "border-base", radius: 8, shadow: "floating", role: "region", label: title,
          onPress: target.openMenu === undefined ? undefined : () => setMenu(target),
        }, [
          // Keep the padding inside the scrollable content so it remains visible at the end.
          ui.col({ w: "full", px: 16, pt: 12, pb: 16, gap: 12 }, children),
        ])
      })
    },
  })

  function onSessionEvent(name, handler) {
    Server.OnEvent(name).Connect(event => {
      const data = event.data?.sessionID ? event.data : event.data?.data
      if (scope && scope.serverId === event.serverId && scope.id === data?.sessionID) handler(scope, data)
    })
  }
  onSessionEvent("session.step.started", (target, data) => {
    if (data.model?.providerID === "openai" && Server.IsLive()) target.runs.start(target.id)
  })
  for (const name of ["session.execution.succeeded", "session.execution.failed", "session.execution.interrupted", "session.idle"]) {
    onSessionEvent(name, target => target.runs.finish(target.id))
  }
  Server.OnEvent("rpc." + rpcID + ".updated").Connect(event => {
    if (!scope || scope.serverId !== event.serverId || !Server.IsLive()) return
    if (event.directory && scope.directory !== event.directory) return
    return scope.quotas.changed()
  })
  Server.OnEvent("credential.switched").Connect(event => {
    const data = event.data?.integrationID ? event.data : event.data?.data
    if (scope && event.serverId === scope.serverId && data?.integrationID === "openai") {
      return refresh(scope, { force: true })
    }
  })
  Server.Connected.Connect(connected => {
    if (connected && scope) return Popover.IsOpen("usage") ? scope.quotas.refreshMenu() : refresh(scope)
  })
  Sessions.RoutedChanged.Connect(route)
  ctx.Disposing.Connect(() => {
    disposed = true
    rings.dispose()
    close()
    scope?.runs.dispose()
    scope?.quotas.dispose()
  })
  route()
})
