const plugin = require("@opencode/plugin")
const ui = require("@opencode/ui")
const { quotaBadge, quotaWindows, remaining, resetTime } = require("./quota-display")
const { quotaRefresh, quotaPolling } = require("./quota-refresh")

const rpcID = "opencode-codex-toolkit.quota"
const title = "Codex Usage"
const badgeKey = "codex-toolkit-usage-badge"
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

function usageWindow(name, window, i18n, now) {
  const percent = remaining(window)
  return ui.col({ w: "full", gap: 3 }, [
    ui.row({ w: "full", justify: "between", gap: 8 }, [
      ui.text(name, { size: 13, weight: "semibold" }),
      ui.text(percent === null ? "Remaining unavailable" : `${percent}% remaining`, { size: 13 }),
    ]),
    ...(percent !== null ? [ui.row({ w: "full", h: 8, fill: "surface-3" }, [
      ui.box({ w: `${Math.max(0, Math.min(100, percent))}%`, h: 8, fill: "status-success" }, []),
    ])] : []),
    ui.text(resetLabel(window.reset, now), { size: 13 }),
    ...(window.reset == null ? [] : [ui.text(`Reset at ${i18n.Date(window.reset, "dateTime")}`, muted)]),
  ])
}

module.exports = plugin.defineWindow(ctx => {
  const { Sessions, Server, Popover, Menu, Dialog, Commands, Layout, System, I18n, Toast } = ctx.services
  const changed = ctx.CreateSignal()
  const retryKeys = new Map()
  let scope
  let disposed = false

  async function rpc(target, method, input) {
    const result = await Server.RpcAsync(rpcID, method, input, {
      server: target.serverId, directory: target.directory, timeout: 30,
    })
    if (!result.ok || result.json?.output == null) throw new Error("Codex RPC unavailable")
    return result.json.output
  }

  function current(target) {
    return !disposed && scope === target
  }

  async function refresh(target, full = Popover.IsOpen("usage"), force = false) {
    if (!target || !current(target) || !Server.IsLive()) return
    await target.quotas.refresh({ activeOnly: !full, includeCreditExpiry: full, force })
  }

  function route() {
    const session = Sessions.Routed()
    if (session && scope?.id === session.id && scope.serverId === session.serverId &&
      scope.directory === session.directory) return
    scope?.runs.dispose()
    scope?.quotas.dispose()
    if (Popover.IsOpen("usage")) Popover.Close()
    scope = session && {
      id: session.id, serverId: session.serverId, directory: session.directory,
      active: undefined, accounts: undefined, error: false,
    }
    changed.Fire()
    const target = scope
    if (!target) return
    target.runs = quotaPolling(() => refresh(target), {
      now: () => System.Now(), schedule: (fn, ms) => task.delay(ms / 1000, fn), cancel: timer => task.cancel(timer),
    })
    target.quotas = quotaRefresh(({ activeOnly, includeCreditExpiry }) =>
      rpc(target, "status", { activeOnly, includeCreditExpiry }), snapshot => {
      target.active = snapshot.active
      target.accounts = snapshot.accounts
      target.error = snapshot.error
      target.runs.observed(Math.max(1000, snapshot.refreshAfterMs ?? 60_000))
      changed.Fire()
    })
    if (Server.IsLive() && session.busy && session.providerId === "openai") {
      target.runs.observed(1000)
      target.runs.start(target.id)
    }
    task.spawn(() => refresh(target))
  }

  function showPopover() {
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
    return refresh(target, true)
  }

  function toggle(target) {
    if (!current(target)) return
    if (Popover.IsOpen("usage")) return Popover.Close()
    return open(target)
  }

  function connect(target) {
    if (!current(target) || !Server.CanWrite()) return
    Popover.Close()
    if (!Commands.Run("provider.connect")) Toast.Info("Open Settings → Providers to connect an OpenAI account.")
  }

  function transferHelp(target, exporting) {
    if (!current(target)) return
    Popover.Close()
    return Dialog.AlertAsync({
      title: exporting ? "Export account" : "Import account",
      body: "Use Codex Usage in OpenCode Desktop (Electron) or the terminal to transfer a saved sign-in.",
    })
  }

  async function accountMenu(target, account, anchorKey, enabled) {
    if (!current(target) || !Popover.IsOpen("usage")) return
    const items = []
    if (!account.active) items.push({ id: "switch", title: "Switch to this account", enabled })
    items.push({ id: "export", title: "Export account" })
    const choice = await Menu.OpenAsync({ anchorKey, align: "end", label: `Actions for ${account.label}`, items })
    if (!current(target) || !Popover.IsOpen("usage")) return
    if (choice === "switch") return act(target, account, false)
    if (choice === "export") return transferHelp(target, true)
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
        const key = JSON.stringify([target.serverId, account.id, account.identity])
        const idempotencyKey = retryKeys.get(key) ?? System.RandomId()
        retryKeys.set(key, idempotencyKey)
        const { outcome } = await rpc(target, "redeem", { id: account.id, identity: account.identity, idempotencyKey })
        if (!Object.hasOwn(outcomes, outcome)) throw new Error("Unknown reset outcome")
        retryKeys.delete(key)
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
      target.pending = false
      if (current(target)) changed.Fire()
      await refresh(target, Popover.IsOpen("usage"), true)
    }
  }

  ctx.AddSlot({
    id: "badge", at: "session.header", order: 9,
    render(view, props) {
      if (!props.active || !scope || scope.id !== props.sessionId) return null
      const target = scope
      const expanded = Popover.IsOpen("usage")
      return view.Memo(badgeKey, `${changed.Version()}:${Boolean(props.compact)}:${expanded}`, () => {
        const text = props.compact ? title : quotaBadge(target.active)
        // Rune assigns the slot root its own key; keep the anchor on a child.
        return ui.row({ shrink: true }, [ui.row({
          key: badgeKey, label: `Show Codex usage: ${text}`, role: "button", focusable: true,
          h: 26, px: 6, gap: 4, align: "center", maxW: 300, shrink: true, radius: 4,
          fill: expanded ? "surface-hover" : undefined, hover: "surface-hover", onPress: () => toggle(target),
        }, [ui.text(text, { size: 13, truncate: true, shrink: true }), ui.text("▾", { size: 10 })])])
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
        const children = [
          ui.row({ w: "full", justify: "between", align: "center", wrap: true, gap: 6 }, [
            ui.text(title, { size: 14, weight: "semibold" }),
            ui.row({ gap: 6, align: "center" }, [
              ui.button({ text: "Add account", size: "small", variant: "contrast", disabled: !writable, onPress: () => connect(target) }),
              ui.button({ text: "Import account", size: "small", variant: "ghost",
                help: "Account transfer is available in Electron and the terminal.",
                onPress: () => transferHelp(target, false) }),
            ]),
          ]),
        ]
        if (!live || target.error) {
          children.push(ui.text(live ? "Codex limits unavailable. Check that the toolkit server plugin is installed."
            : "Connect to an OpenCode server to see Codex limits.", { color: "text-weak", wrap: true }))
        } else if (!target.accounts?.length) {
          children.push(ui.text(target.accounts ? "No saved ChatGPT accounts" : "Loading Codex limits…", { color: "text-weak" }))
        }
        const actionsDisabled = !writable || !!target.pending || target.error
        const now = System.Now()
        for (const account of live ? target.accounts ?? [] : []) {
          const ready = account.state === "ready"
          const menuKey = `codex-toolkit-account-menu-${account.id}`
          const observed = account.observed ?? account.windows[0]?.observed
          const summary = account.summary ?? account.description
          const { short, weekly, name } = quotaWindows(account)
          const details = [
            ui.divider(),
            ui.row({ w: "full", justify: "between", align: "center", wrap: true, gap: 6 }, [
              ui.row({ gap: 8, align: "center", shrink: true }, [
                ui.text(account.label, { size: 13, weight: "semibold", wrap: true, shrink: true }),
                ...(account.active ? [ui.box({ px: 6, py: 1, border: "border-weak", radius: 8 }, [ui.text("Active", muted)])] : []),
              ]),
              ...(ready ? [ui.row({ align: "center", justify: "end", grow: 1, gap: 4 }, [
                ...(observed == null ? [] : [ui.text(`Last checked ${I18n.Date(observed, "time")}`, {
                  ...muted, help: I18n.Date(observed, "dateTime"),
                })]),
                ui.button({ key: menuKey, text: "⋯", label: `Actions for ${account.label}`, size: "small",
                  variant: "ghost", menuTrigger: true, onPress: () => accountMenu(target, account, menuKey, !actionsDisabled) }),
              ])] : []),
            ]),
            ...(summary ? [ui.text(summary, muted)] : []),
          ]
          if (ready) {
            if (short) details.push(usageWindow(`${name} window`, short, I18n, now))
            details.push(weekly ? usageWindow("Weekly", weekly, I18n, now) : ui.text("Weekly limit unavailable", muted))
            details.push(ui.row({ w: "full", justify: "between", align: "center", wrap: true, gap: 6, mt: 4 }, [
              ui.text(`Reset credits: ${account.resetCredits ?? "N/A"}`, { size: 13 }),
              ...(account.resetCredits > 0 ? [ui.button({
                text: "Use a reset credit", size: "small", disabled: actionsDisabled, onPress: () => act(target, account, true),
              })] : []),
            ]))
            if (account.creditExpiry != null) details.push(ui.text(`Next credit expires: ${I18n.Date(account.creditExpiry, "dateTime")}`, muted))
          } else {
            details.push(ui.row({}, [
              ui.button({ text: "Reconnect", size: "small", disabled: actionsDisabled, onPress: () => connect(target) }),
            ]))
          }
          children.push(ui.col({ key: `codex-account-${account.id}`, w: "full", gap: 8 }, details))
        }
        if (live && target.error) children.push(ui.row({}, [
          ui.button({ text: "Retry", size: "small", disabled: !!target.pending, onPress: () => refresh(target, true) }),
        ]))
        return ui.col({ w: 400, maxH: 560, px: 16, py: 12, gap: 12, scrollY: true,
          fill: "surface-1", border: "border-base", radius: 8, shadow: "floating", role: "region", label: title,
        }, children)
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
  Server.OnEvent("credential.switched").Connect(event => {
    const data = event.data?.integrationID ? event.data : event.data?.data
    if (scope && event.serverId === scope.serverId && data?.integrationID === "openai") {
      return refresh(scope, Popover.IsOpen("usage"), true)
    }
  })
  Server.Connected.Connect(connected => { if (connected) return refresh(scope) })
  Sessions.RoutedChanged.Connect(route)
  ctx.Disposing.Connect(() => {
    disposed = true
    scope?.runs.dispose()
    scope?.quotas.dispose()
  })
  route()
})
