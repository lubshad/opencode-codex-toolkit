const plugin = require("@opencode/plugin")
const ui = require("@opencode/ui")

const rpcID = "opencode-codex-toolkit.quota"
const title = "Codex Usage"
const weekly = 10080
const duration = minutes => minutes === weekly ? "Weekly" : minutes % 60 ? `${minutes}m` : `${minutes / 60}h`
const known = window => Number.isFinite(window.remaining)
const outcomes = {
  reset: "Codex limits reset.",
  nothingToReset: "Nothing to reset.",
  noCredit: "No reset credit available.",
  alreadyRedeemed: "Reset credit already redeemed.",
}

module.exports = plugin.defineWindow(ctx => {
  const { Sessions, Server, Dialog, System, I18n, Toast } = ctx.services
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

  async function refresh(target, full = Dialog.IsOpen("usage"), force = false) {
    if (!target || !current(target) || !Server.IsLive()) return
    if (target.refreshing && !full && !force) return
    const revision = ++target.revision
    target.refreshing = true
    try {
      const result = await rpc(target, "status", { activeOnly: !full, includeCreditExpiry: full })
      if (!current(target) || revision !== target.revision) return
      if (!Array.isArray(result.accounts)) throw new Error("Invalid Codex status")
      target.active = result.accounts.find(account => account.active)
      if (full) target.accounts = result.accounts
      target.error = false
      target.pollMs = Number.isFinite(result.refreshAfterMs) ? Math.max(1000, result.refreshAfterMs) : 60_000
    } catch {
      if (!current(target) || revision !== target.revision) return
      target.error = true
      target.pollMs = 60_000
    } finally {
      if (revision === target.revision) target.refreshing = false
    }
    changed.Fire()
  }

  function cancelPoll(target) {
    if (target?.timer != null) {
      task.cancel(target.timer)
      target.timer = undefined
    }
  }

  function poll(target) {
    if (!target || !current(target) || !Server.IsLive() || !target.running || target.timer != null) return
    target.timer = task.delay(target.pollMs / 1000, async () => {
      target.timer = undefined
      await refresh(target)
      poll(target)
    })
  }

  function route() {
    const session = Sessions.Routed()
    if (session && scope?.id === session.id && scope.serverId === session.serverId &&
      scope.directory === session.directory) return
    cancelPoll(scope)
    if (Dialog.IsOpen("usage")) Dialog.Close()
    scope = session && {
      id: session.id, serverId: session.serverId, directory: session.directory,
      revision: 0, pollMs: 1000, running: session.busy && session.providerId === "openai",
    }
    changed.Fire()
    const target = scope
    if (target) task.spawn(async () => {
      await refresh(target)
      poll(target)
    })
  }

  function open() {
    if (!scope) return
    Dialog.Open("usage")
    return refresh(scope, true)
  }

  async function act(target, account, redeem) {
    if (!current(target) || target.pending || !Server.CanWrite() ||
      !target.accounts?.some(row => row.id === account.id && row.identity === account.identity && row.state === "ready")) return
    target.pending = true
    changed.Fire()
    try {
      if (redeem) {
        const confirmed = await Dialog.ConfirmAsync({
          title: "Use a reset credit?",
          body: `Use 1 reset credit to reset Codex limits for ${account.label} now?`,
          confirmLabel: "Use 1 credit", destructive: true,
        })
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
        if (current(target)) Toast.Success(`Switched to ${account.label}`)
      }
    } catch {
      if (current(target)) Toast.Error(redeem
        ? "Could not confirm the reset. Check the refreshed limits before retrying."
        : "Could not switch accounts. Try again.")
    } finally {
      target.pending = false
      if (current(target)) changed.Fire()
      await refresh(target, Dialog.IsOpen("usage"), true)
    }
  }

  ctx.AddSlot({
    id: "badge", at: "session.header", order: 10,
    render(view, props) {
      if (!props.active || !scope || scope.id !== props.sessionId) return null
      return view.Memo("codex-usage-badge", `${changed.Version()}:${Boolean(props.compact)}`, () => {
        const active = scope.active
        const window = active?.windows.filter(known).sort((a, b) => a.minutes - b.minutes)[0]
        const text = props.compact || !active ? title
          : `Codex · ${active.label}${window ? ` · ${duration(window.minutes)} ${window.remaining}%` : ""}`
        return ui.button({ text, label: `Show Codex usage: ${text}`, variant: "ghost", size: "small", onPress: open })
      })
    },
  })
  ctx.AddCommand({ id: "usage", title, slash: { name: "codex" }, enabled: () => !!Sessions.Routed(), run: open })
  ctx.AddDialog({
    id: "usage", title,
    render(view) {
      const target = scope
      if (!target) return null
      const live = Server.IsLive()
      const writable = Server.CanWrite()
      return view.Memo("codex-usage-body", `${changed.Version()}:${live}:${writable}:${I18n.Locale().id}`, () => {
        const children = []
        if (!live || target.error) {
          children.push(ui.text(live ? "Codex limits unavailable. Check that the toolkit server plugin is installed."
            : "Connect to an OpenCode server to see Codex limits.", { color: "text-weak", wrap: true }))
        } else if (!target.accounts?.length) {
          children.push(ui.text(target.accounts ? "No saved ChatGPT accounts" : "Loading Codex limits…", { color: "text-weak" }))
        }
        for (const account of target.accounts ?? []) {
          const windows = [
            account.windows.filter(window => window.minutes < weekly).sort((a, b) => a.minutes - b.minutes)[0],
            account.windows.find(window => window.minutes === weekly),
          ]
          const details = windows.map((window, index) => ui.text(window
            ? `${duration(window.minutes)}: ${known(window) ? `${window.remaining}% remaining` : "unavailable"}`
              + (window.reset == null ? "" : ` · Resets ${I18n.Date(window.reset, "dateTime")}`)
            : `${index ? "Weekly" : "Short window"}: unavailable`, { wrap: true }))
          const actionsDisabled = !writable || target.pending || target.error
          if (account.state === "ready" && !account.active) details.push(ui.button({
            text: "Switch to this account", size: "small", disabled: actionsDisabled, onPress: () => act(target, account, false),
          }))
          if (account.state === "ready" && account.resetCredits > 0) details.push(ui.button({
            text: "Use a reset credit", size: "small", disabled: actionsDisabled, onPress: () => act(target, account, true),
          }))
          children.push(ui.col({ gap: 6, pad: 12, fill: "surface-1", radius: 6 }, [
            ui.text(`${account.label}${account.active ? " · Active" : ""}`, { weight: "semibold", wrap: true }),
            ...(account.description ? [ui.text(account.description, { color: "text-weak", wrap: true })] : []),
            ui.text(`Reset credits: ${account.resetCredits ?? "unavailable"}`
              + (account.creditExpiry == null ? "" : ` · Expires ${I18n.Date(account.creditExpiry, "dateTime")}`), { wrap: true }),
            ...details,
          ]))
        }
        if (live) children.push(ui.button({ text: "Refresh", size: "small", disabled: target.pending, onPress: () => refresh(target, true) }))
        return ui.col({ w: "full", pad: 16, gap: 8 }, children)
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
    if (data.model?.providerID !== "openai") return
    target.running = true
    poll(target)
  })
  for (const name of ["session.execution.succeeded", "session.execution.failed", "session.execution.interrupted", "session.idle"]) {
    onSessionEvent(name, target => {
      if (!target.running) return
      target.running = false
      cancelPoll(target)
      return refresh(target, Dialog.IsOpen("usage"), true)
    })
  }
  Server.OnEvent("credential.switched").Connect(event => {
    const data = event.data?.integrationID ? event.data : event.data?.data
    if (scope && event.serverId === scope.serverId && data?.integrationID === "openai") {
      return refresh(scope, Dialog.IsOpen("usage"), true)
    }
  })
  Server.Connected.Connect(connected => { if (connected) return refresh(scope) })
  Sessions.RoutedChanged.Connect(route)
  ctx.Disposing.Connect(() => {
    disposed = true
    cancelPoll(scope)
  })
  route()
})
