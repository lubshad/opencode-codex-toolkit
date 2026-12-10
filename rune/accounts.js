const ui = require("@opencode/ui")
const { beginBrowserSignIn, replaceAccount, importAccount, fileBridge } = require("./workflows")

module.exports = function accountActions(ctx, { current, rpc, refresh, changed }) {
  const { App, Server, Servers, Workspace, Process, System, Dialog, Toast, Popover } = ctx.services
  let login

  function client(target) {
    const options = { server: target.serverId, directory: target.directory, timeout: 30 }
    async function request(method, path, body, cleanup = false) {
      if (!cleanup && (!current(target) || !Server.CanWrite())) throw Error("Server unavailable.")
      const res = await Server.RequestAsync(method, path, body ?? null, options)
      if (!res.ok) throw Error("Account request failed.")
      return res.json?.data ?? res.json
    }
    const oauth = "/api/integration/openai/connect/oauth"
    const attempt = id => oauth + "/" + Server.EncodeUri(id)
    const cred = id => "/api/credential/" + Server.EncodeUri(id)
    return {
      accounts: () => rpc(target, "accounts", {}),
      oauth: {
        connect: async ({ methodID, label }) => ({ data: await request("POST", oauth, { methodID, ...(label ? { label } : {}) }) }),
        status: async ({ attemptID }) => ({ data: await request("GET", attempt(attemptID)) }),
        complete: ({ attemptID, code }) => request("POST", attempt(attemptID) + "/complete", { code }),
        cancel: ({ attemptID }) => request("DELETE", attempt(attemptID), null, true),
      },
      credential: {
        create: input => request("POST", "/api/credential", input),
        update: ({ credentialID, label }) => request("PATCH", cred(credentialID), { label }),
        activate: ({ credentialID }) => request("POST", cred(credentialID) + "/activate"),
        remove: ({ credentialID }) => request("DELETE", cred(credentialID)),
      },
    }
  }

  function dismiss() {
    const state = login
    if (!state) return
    login = undefined
    if (state.timer) task.cancel(state.timer)
    state.editor.SetText("")
    if (state.attempt) task.spawn(() => state.attempt.cancel())
    changed.Fire()
  }

  function close() {
    dismiss()
    if (Dialog.IsOpen("connect")) Dialog.Close()
  }

  function finish(state, status) {
    if (login !== state || status === "pending") return
    close()
    if (status === "complete") {
      Toast.Success(state.account ? "Account reconnected" : "Account added")
      return refresh(state.target, { full: true, force: true })
    }
    Toast.Error("Sign-in did not complete. Try again.")
  }

  function poll(state) {
    if (login !== state) return
    state.timer = task.delay(2, async () => {
      state.timer = undefined
      try { await finish(state, await state.attempt.status()) }
      catch { if (login === state) state.error = "Could not check authorization. Retrying…" }
      changed.Fire()
      poll(state)
    })
  }

  async function connect(target, account) {
    if (!current(target) || !Server.CanWrite() || target.pending || login) return
    Popover.Close()
    const endpoint = Servers.Endpoint(target.serverId)
    const state = { target, account, editor: ctx.CreateEditor(""), expanded: endpoint?.sameMachine === false }
    login = state
    Dialog.Open("connect")
    try {
      const attempt = await beginBrowserSignIn(client(target).oauth, account?.label)
      if (login !== state || !current(target)) return attempt.cancel()
      state.attempt = attempt
      if (!/^https:\/\//i.test(attempt.url)) throw Error()
      System.OpenExternal(attempt.url)
      poll(state)
    } catch {
      if (login === state) {
        close()
        Toast.Error("Could not start Codex browser sign-in. Try again.")
      }
    }
    changed.Fire()
  }

  async function submit(state) {
    if (state !== login || state.busy || state.accepted || !state.expanded || !state.editor.Text().trim()) return
    state.busy = true
    state.error = ""
    changed.Fire()
    try {
      const result = await state.attempt.submit(state.editor.Text())
      if (result.redirectRejected) state.error = "Check the full redirect URL and try again."
      else { state.editor.SetText(""); state.accepted = true }
      await finish(state, result.status)
    } catch { state.error = "Could not submit the redirect URL. Try again." }
    finally { state.busy = false; changed.Fire() }
  }

  ctx.AddDialog({ id: "connect", title: "Connect › OpenAI", size: "tall", radius: 12, onDismiss: dismiss, render(view) {
    const s = login
    if (!s) return null
    return view.Memo("codex-connect", changed.Version() + ":" + s.editor.Version(), () => {
      const nodes = [ui.row({ w: "full", align: "center", justify: "between" }, [
        ui.row({ align: "center", gap: 6 }, [
          ui.text("Connect", { color: "text-weak" }), ui.icon("chevron-right", { size: 14 }),
          ui.icon("openai", { size: 16 }), ui.text("OpenAI", { weight: "medium" }),
        ]),
        ui.iconButton({ icon: "close", label: "Close", size: "small", onPress: close }),
      ]), ui.text("Your browser opens so you can sign in to OpenAI. Come back here when you are done.",
        { color: "text-weak", wrap: true })]
      if (s.attempt?.paste) {
        const section = [ui.divider(), ui.row({
          key: "codex-redirect-toggle", role: "button", label: "Signing in from another device?",
          align: "center", gap: 6, w: "full", h: 48,
          onPress: () => {
            if (s.busy || s.accepted) return
            s.expanded = !s.expanded
            changed.Fire()
            if (s.expanded) task.defer(() => { if (login === s && s.expanded) s.editor.Focus() })
          },
        }, [ui.icon(s.expanded ? "chevron-down" : "chevron-right", { size: 14 }), ui.text("Signing in from another device?")])]
        if (s.expanded) section.push(ui.col({ w: "full", gap: 8, pb: 16 }, [
          ui.text("If your browser can't reach the machine running OpenCode, paste the URL it was redirected to.",
            { color: "text-weak", wrap: true }),
          ui.text("Redirect URL", { weight: "medium" }),
          ui.field({ editor: s.editor, label: "Redirect URL", placeholder: "http://127.0.0.1:…/callback?code=…",
            w: "full", size: "large", invalid: !!s.error, disabled: s.busy || s.accepted, onSubmit: () => submit(s) }),
        ]))
        section.push(ui.divider())
        nodes.push(ui.col({ w: "full", align: "start", pt: 12 }, section))
      }
      if (s.error) nodes.push(ui.text(s.error, { wrap: true, role: "alert" }))
      if (s.attempt) {
        const ready = s.expanded && !s.accepted && !!s.editor.Text().trim()
        nodes.push(ui.row({ w: "full", justify: "end", gap: 8, pt: 8 }, [
          ui.button({ text: "Open browser", variant: "ghost", onPress: () => System.OpenExternal(s.attempt.url) }),
          ui.button({ text: ready ? "Continue" : "Waiting for authorization", variant: ready ? "submit" : "neutral",
            disabled: !ready || s.busy, loading: !ready || s.busy, onPress: () => submit(s) }),
        ]))
      } else nodes.push(ui.text("Opening browser…"))
      return ui.col({ w: "full", px: 16, py: 16, gap: 8 }, nodes)
    })
  } })

  async function action(target, work) {
    if (!current(target) || !Server.CanWrite() || target.pending || login) return
    target.pending = true
    Popover.Close()
    changed.Fire()
    try {
      const message = await work(client(target))
      if (current(target) && message) Toast.Success(message)
    } catch (error) {
      if (current(target)) Toast.Error(error.message || "Account operation failed.")
    } finally {
      target.pending = false
      changed.Fire()
      await refresh(target, { full: true, force: true })
    }
  }

  function replace(target, old) {
    const candidate = target.accounts.find(row => row.id === old.replacementID)
    if (!candidate) return
    return action(target, async server => {
      if (!await Dialog.ConfirmAsync({ title: "Replace " + old.label + "?", body: "Keep " + candidate.description +
        " and remove the old sign-in.", confirmLabel: "Replace sign-in", destructive: true }) || !current(target)) return
      await replaceAccount(server.credential, server.accounts, old.id, candidate)
      return "Old sign-in replaced."
    })
  }

  async function file(action, path, contents) {
    const spec = { program: "node", args: ["--input-type=commonjs", "-e", fileBridge, "--", action, path || ""], stdin: contents || "", timeout: 300 }
    let result = await Process.RunAsync(spec)
    // Finder-launched apps do not always inherit the shell's Homebrew PATH.
    if (App.Platform === "macos") {
      for (const program of ["/opt/homebrew/bin/node", "/usr/local/bin/node"]) {
        if (result.ok || result.code != null || result.timedOut) break
        result = await Process.RunAsync({ ...spec, program })
      }
    }
    if (!result.ok) throw Error("Could not " + action + " the backup. Check that Node.js is available to Rune and the folder is accessible.")
    return result.stdout
  }

  function transfer(target, account) {
    return action(target, async server => {
      const url = Servers.Endpoint(target.serverId)?.url || ""
      if (!/^https:\/\//i.test(url) && !/^http:\/\/(localhost|127\.0\.0\.1|\[::1\])(:[0-9]+)?(\/|$)/i.test(url)) {
        throw Error("Account transfer requires HTTPS or a local connection.")
      }
      if (account) {
        const path = await file("pick")
        if (!path || !current(target)) return
        const confirmReplace = () => Dialog.ConfirmAsync({
          title: "Replace existing backup?", body: path, confirmLabel: "Replace", destructive: true,
        })
        const exists = await file("check", path) === "exists"
        if (!current(target)) return
        if (exists && (!await confirmReplace() || !current(target))) return
        const { bundle } = await rpc(target, "exportAccount", { id: account.id })
        if (!current(target)) return
        if (await file(exists ? "replace" : "write", path, bundle) === "exists") {
          if (!current(target) || !await confirmReplace() || !current(target)) return
          await file("replace", path, bundle)
        }
        return "Account exported."
      }
      const paths = await Workspace.PickFileAsync({ title: "Import account", multiple: false, extensions: ["json"] })
      if (!paths?.length || !current(target)) return
      const bundle = await file("read", paths[0])
      if (!current(target)) return
      const outcome = await importAccount(server.credential, server.accounts, bundle)
      if (outcome === "relinkActive") return "Older sign-in imported and active. Reconnect it before using chat."
      return outcome === "imported" ? "Account imported and selected." : "Account imported. Reconnect it from Codex Usage."
    })
  }
  return { connect, replace, transfer, close }
}
