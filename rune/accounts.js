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
      return refresh(state.target, true, true)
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
    const state = { target, account, editor: ctx.CreateEditor("") }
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
    if (state !== login || state.busy || !state.editor.Text().trim()) return
    state.busy = true
    state.error = ""
    changed.Fire()
    try {
      const result = await state.attempt.submit(state.editor.Text())
      if (result.redirectRejected) state.error = "Check the full redirect URL and try again."
      else state.editor.SetText("")
      await finish(state, result.status)
    } catch { state.error = "Could not submit the redirect URL. Try again." }
    finally { state.busy = false; changed.Fire() }
  }

  ctx.AddDialog({ id: "connect", title: "Connect › OpenAI", onDismiss: dismiss, render(view) {
    const s = login
    if (!s) return null
    return view.Memo("codex-connect", changed.Version() + ":" + s.editor.Version(), () => {
      const button = (text, onPress, disabled = false) => ui.button({ text, onPress, disabled })
      const nodes = [ui.text("Connect › OpenAI", { weight: "semibold" }),
        ui.text("Your browser opens so you can sign in to OpenAI. Come back here when you are done.", { wrap: true })]
      if (s.attempt?.paste) {
        nodes.push(button("Signing in from another device?", () => { s.expanded = !s.expanded; changed.Fire() }))
        if (s.expanded) nodes.push(ui.field({ editor: s.editor, label: "Redirect URL", placeholder: "Paste the full redirect URL" }))
      }
      if (s.error) nodes.push(ui.text(s.error, { wrap: true }))
      if (s.attempt) {
        nodes.push(button("Open browser", () => System.OpenExternal(s.attempt.url)))
        const hasCode = s.expanded && s.editor.Text().trim()
        nodes.push(button(hasCode ? "Submit redirect URL" : "Waiting for authorization", () => submit(s), !hasCode || s.busy))
      } else nodes.push(ui.text("Opening browser…"))
      nodes.push(button("Cancel", close))
      return ui.col({ w: "full", px: 16, py: 16, gap: 12 }, nodes)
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
      await refresh(target, true, true)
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
        const { bundle } = await rpc(target, "exportAccount", { id: account.id })
        if (!current(target)) return
        if (await file("write", path, bundle) === "exists") {
          if (!await Dialog.ConfirmAsync({ title: "Replace existing backup?", body: path, confirmLabel: "Replace", destructive: true }) || !current(target)) return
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
