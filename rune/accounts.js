const ui = require("@opencode/ui")
const { accountImportMessage, beginBrowserSignIn, replaceAccount, importAccounts, fileBridge } = require("./workflows")

module.exports = function accountActions(ctx, { current, rpc, refresh, changed }) {
  const { App, Server, Servers, Workspace, System, Dialog, Toast, Popover } = ctx.services
  // Finder-launched apps do not always inherit the shell's Homebrew PATH.
  const nodePrograms = App?.Platform === "macos" ? ["node", "/opt/homebrew/bin/node", "/usr/local/bin/node"] : ["node"]
  let login
  let exportSelection
  let cancelExport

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
      match: input => rpc(target, "matchSignIn", input),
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
    cancelExport?.()
    dismiss()
    if (Dialog.IsOpen("connect")) Dialog.Close()
    if (exportSelection) dismissExport()
    if (Dialog.IsOpen("export-accounts")) Dialog.Close()
  }

  function finish(state, status) {
    if (login !== state || status === "pending") return
    close()
    if (status === "complete") {
      Toast.Success(state.attempt.message())
      return refresh(state.target, { includeCreditExpiry: true, force: true })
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
      const server = client(target)
      const attempt = await beginBrowserSignIn(server.oauth, { account, match: server.match, plan: input => rpc(target, "reconnectPlan", input), credential: server.credential })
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
      await refresh(target, { includeCreditExpiry: true, force: true })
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

  function rename(target, account) {
    return action(target, async server => {
      const name = await Dialog.PromptAsync({ title: "Rename account", initial: account.label, confirmLabel: "Rename" })
      if (name == null || !current(target)) return
      const label = name.trim()
      if (!label) throw Error("Enter a name for the account.")
      if (label === account.label) return
      await server.credential.update({ credentialID: account.id, label })
      return "Account renamed."
    })
  }

  function remove(target, account) {
    return action(target, async server => {
      if (!await Dialog.ConfirmAsync({
        title: `Remove ${account.label}?`, body: "This removes the saved sign-in from this OpenCode server.",
        confirmLabel: "Remove account", destructive: true,
      }) || !current(target)) return
      await server.credential.remove({ credentialID: account.id })
      return "Account removed."
    })
  }

  async function file(action, path) {
    for (const program of nodePrograms) {
      const result = await ctx.services.Process.RunAsync({
        program, args: ["--input-type=commonjs", "-e", fileBridge, "--", action, path || ""], timeout: 300,
      })
      if (result.ok) return result.stdout
      if (result.code != null || result.timedOut) break
    }
    throw Error("Could not " + action + " the backup. Check that Node.js is available to Rune and the folder is accessible.")
  }

  async function saveExport(target, path, replace, load) {
    const failure = () => Error("Could not save the backup. Check that Node.js is available and the folder is writable.")
    for (const program of nodePrograms) {
      if (!current(target) || !Server.CanWrite()) return
      const child = ctx.services.Process.Spawn({
        program, args: ["--input-type=commonjs", "-e", fileBridge, "--", replace ? "replace" : "write", path],
        keepStdin: true, timeout: 60,
      })
      let ready, prepared
      const opened = new Promise(resolve => { ready = resolve })
      const received = new Promise(resolve => { prepared = resolve })
      const output = child.Output.Connect((stream, line) => {
        if (stream !== "stdout") return
        for (const token of line.trim().split(/\r?\n/)) {
          if (token === "ready") ready(true)
          else if (token === "prepared") prepared(true)
        }
      })
      const exited = child.WaitAsync().then(exit => {
        ready(false)
        prepared(false)
        return exit
      })
      const cancel = () => child.Write("", true)
      cancelExport = cancel
      try {
        if (!await opened) {
          const exit = await exited
          if (exit.code === 3) return "exists"
          if (exit.code == null && !exit.timedOut && !exit.killed) continue
          throw failure()
        }
        if (!current(target) || !Server.CanWrite()) return
        const bundle = await load()
        if (!current(target) || !Server.CanWrite()) return
        if (!child.Write(JSON.stringify(bundle) + "\n") || !await received) throw failure()
        if (!current(target) || !Server.CanWrite()) return
        if (!child.Write("commit\n", true)) throw failure()
        const exit = await exited
        if (exit.code === 0) return "saved"
        if (exit.code === 3) return "exists"
        throw failure()
      } finally {
        cancel()
        await exited
        output?.Disconnect()
        if (cancelExport === cancel) cancelExport = undefined
      }
    }
    throw failure()
  }

  function transfer(target, selection) {
    return action(target, async server => {
      const url = Servers.Endpoint(target.serverId)?.url || ""
      if (!/^https:\/\//i.test(url) && !/^http:\/\/(localhost|127\.0\.0\.1|\[::1\])(:[0-9]+)?(\/|$)/i.test(url)) {
        throw Error("Account transfer requires HTTPS or a local connection.")
      }
      if (selection) {
        const batch = Array.isArray(selection)
        const path = await file("pick", batch ? "multiple" : "")
        if (!path || !current(target)) return
        const confirmReplace = () => Dialog.ConfirmAsync({
          title: "Replace existing backup?", body: path, confirmLabel: "Replace", destructive: true,
        })
        const load = async () => {
          const { bundle } = batch
            ? await rpc(target, "exportAccounts", { ids: selection })
            : await rpc(target, "exportAccount", { id: selection.id })
          return bundle
        }
        let result = await saveExport(target, path, false, load)
        if (result === "exists") {
          if (!current(target) || !await confirmReplace() || !current(target)) return
          result = await saveExport(target, path, true, load)
        }
        if (result !== "saved") return
        return batch && selection.length > 1 ? `${selection.length} accounts exported.` : "Account exported."
      }
      const paths = await Workspace.PickFileAsync({ title: "Import accounts", multiple: true, extensions: ["json"] })
      if (!paths?.length || !current(target)) return
      const bundles = []
      for (const path of paths) {
        bundles.push(await file("read", path))
        if (!current(target)) return
      }
      const outcome = await importAccounts(server.credential, server.accounts, server.match, bundles)
      const message = accountImportMessage(outcome)
      if ("reason" in outcome) {
        if (current(target)) Toast.Error(message)
        return
      }
      return message
    })
  }
  function dismissExport() {
    exportSelection = undefined
    changed.Fire()
  }

  function selectExport(target, accounts) {
    if (!current(target) || !Server.CanWrite() || target.pending || login || exportSelection || !accounts.length) return
    exportSelection = { target, accounts, checked: new Set(accounts.map(account => account.id)) }
    Popover.Close()
    Dialog.Open("export-accounts")
    changed.Fire()
  }

  ctx.AddDialog({
    id: "export-accounts", title: "Export accounts", size: "tall", onDismiss: dismissExport,
    render(view) {
      const state = exportSelection
      if (!state) return null
      return view.Memo("codex-export-accounts", changed.Version(), () => ui.col({ w: "full", pad: 16, gap: 12 }, [
        ui.text("Export accounts", { size: 16, weight: "semibold" }),
        ui.text("Choose which accounts to save in one OpenCode JSON file.", { wrap: true, color: "text-weak" }),
        ui.col({ w: "full", maxH: 320, scrollY: true, gap: 8 }, state.accounts.map(account => ui.checkbox({
          key: account.id, text: account.label, description: account.summary || account.description,
          checked: state.checked.has(account.id),
          onChange: ({ checked }) => {
            if (exportSelection !== state) return
            if (checked) state.checked.add(account.id)
            else state.checked.delete(account.id)
            changed.Fire()
          },
        }))),
        ui.row({ w: "full", justify: "end", gap: 8 }, [
          ui.button({ text: "Cancel", variant: "ghost", onPress: () => {
            dismissExport()
            Dialog.Close()
          } }),
          ui.button({ text: "Export", variant: "contrast", disabled: !state.checked.size, onPress: () => {
            if (exportSelection !== state || !state.checked.size) return
            const ids = state.accounts.filter(account => state.checked.has(account.id)).map(account => account.id)
            dismissExport()
            Dialog.Close()
            return transfer(state.target, ids)
          } }),
        ]),
      ]))
    },
  })
  return { connect, replace, rename, remove, transfer, selectExport, close }
}
