import { AnalyticsPanel } from "./analytics-panel"
import { Panel, Plugin, Slot, Style } from "@opencode/plugin/gui"
import { signInTarget, redeemResetCredit, replaceSignIn } from "./account-operations"
import { createEffect, createSignal, For, getOwner, onCleanup, onMount, runWithOwner, Show } from "solid-js"
import { createStore, reconcile } from "solid-js/store"
import { accountTransferIpc, setupAccountTransferDesktop } from "./account-transfer-desktop"
import { exportErrors } from "./export-errors"
import { accountImportMessage } from "./account-workflows"
import { watchQuotaRuns } from "./quota-run-refresh"
import { quotaBadge, quotaWindows, remaining as quotaRemaining, resetTime, usageTitle } from "./rune/quota-display.js"
import { quotaAccountCache, quotaRefresh } from "./rune/quota-refresh.js"
import { beginBrowserSignIn } from "./browser-sign-in"
import { quotaRpc, type QuotaAccount, type QuotaStatus, type ResetWindow } from "./quota-rpc"
import styles from "./quota-header.css?inline"

function resetLabel(reset: number | null, now = Date.now()) {
  const time = resetTime(reset, now)
  if (time.state === "unknown") return "Reset time unavailable"
  if (time.state === "passed") return "Reset time passed · awaiting update"
  return `Resets in ${time.duration}`
}

function checkedTime(timestamp: number) {
  const date = new Date(timestamp)
  return date.toLocaleString(undefined, {
    ...(date.toDateString() !== new Date().toDateString() ? { dateStyle: "short" as const } : {}),
    timeStyle: "short",
  })
}

function UsageWindow(props: { name: string; window: ResetWindow; now?: number }) {
  const remaining = () => quotaRemaining(props.window)
  return (
    <div class="codex-usage-window">
      <div class="codex-usage-row">
        <strong>{props.name}</strong>
        <span>{remaining() == null ? "Remaining unavailable" : `${remaining()}% remaining`}</span>
      </div>
      <Show when={remaining() != null}>
        <progress aria-label={`${props.name} quota remaining`} max={100} value={remaining() ?? 0} />
      </Show>
      <div>{resetLabel(props.window.reset, props.now)}</div>
      <Show when={props.window.reset != null}>
        <small>Reset at {new Date(props.window.reset ?? 0).toLocaleString()}</small>
      </Show>
    </div>
  )
}

const outcomes: Record<string, string> = {
  reset: "Codex limits reset.",
  nothingToReset: "Nothing to reset.",
  noCredit: "No reset credit available.",
  alreadyRedeemed: "Reset credit already redeemed.",
}
const noAccounts = "No saved ChatGPT accounts"
const loadingLimits = "Loading Codex limits…"

export default Plugin.define({
  main: setupAccountTransferDesktop,
  setup(ctx) {
    const ui = ctx.ui
    const accountCache = quotaAccountCache()
    ctx.add(Style, styles)
    const analytics = { id: "analytics", title: "Codex Usage" }
    ctx.add(Panel, {
      id: analytics.id, region: "side", width: 600,
      mobile: { title: analytics.title, order: 90, kind: "menu" },
      list: ({ open }) => open.includes(analytics.id) ? [analytics] : [],
      render: props => <AnalyticsPanel {...props} />,
    })
    ctx.add(Slot, {
      at: "session.header",
      render(input) {
        let trigger!: HTMLSpanElement
        let popover!: HTMLElement
        const accountMenuGroup = `codex-account-${crypto.randomUUID()}`
        let popoverRevision = 0
        const [accounts, setAccounts] = createStore<QuotaAccount[]>([])
        const [loaded, setLoaded] = createSignal(false)
        const [loadError, setLoadError] = createSignal(false)
        const empty = () => loaded() && accounts.length === 0
        const status = () => {
          if (loadError()) return loaded()
            ? "Could not refresh Codex limits. Showing last checked values."
            : "Codex limits unavailable"
          if (!loaded()) return loadingLimits
          if (empty()) return noAccounts
        }
        const [pending, setPending] = createSignal<{ creditID?: string; switchID?: string }>()
        const [feedback, setFeedback] = createSignal<Record<string, string | undefined>>({})
        const [transferStatus, setTransferStatus] = createSignal("")
        const [activeAccount, setActiveAccount] = createSignal(accountCache.getActive(input.session.server.id))
        const [now, setNow] = createSignal(Date.now())
        const badge = () => quotaBadge(activeAccount())

        type RefreshOptions = { includeCreditExpiry?: boolean }
        let current: {
          refresh(force?: boolean, options?: RefreshOptions): Promise<void>
          refreshMenu(): Promise<unknown>
          owner: NonNullable<ReturnType<typeof getOwner>>
        } | undefined
        createEffect(() => {
          if (!input.active) return
          const { id: sessionID, directory, server } = input.session
          const { client, data } = server
          const key = JSON.stringify([server.id, directory])
          const cached = accountCache.get(key)
          const cachedActive = accountCache.getActive(server.id)
          const scope = { refresh, refreshMenu: () => quotas.refreshMenu(), owner: getOwner()! }
          current = scope
          setAccounts(cached ? structuredClone(cached) : [])
          setPending(undefined)
          setFeedback({})
          setActiveAccount(cachedActive)
          setLoaded(cached !== undefined)
          setLoadError(false)
          const lifetime = new AbortController()
          const quotas = quotaRefresh(input => client.rpc(quotaRpc).status({
            activeOnly: input.activeOnly, includeCreditExpiry: input.includeCreditExpiry,
          }, { signal: AbortSignal.any([lifetime.signal, AbortSignal.timeout(30_000)]) }) as Promise<QuotaStatus>, snapshot => {
            setActiveAccount(snapshot.active)
            if (!snapshot.error) accountCache.setActive(server.id, snapshot.active)
            if (snapshot.accounts) {
              if (!snapshot.error) accountCache.set(key, snapshot.accounts)
              // Solid reconciles store objects in place; keep the cached rows independent.
              setAccounts(reconcile(structuredClone(snapshot.accounts)))
              setLoaded(true)
            }
            setLoadError(snapshot.error)
            setNow(Date.now())
            runs.observed(snapshot.refreshAfterMs)
          }, { accounts: cached, active: cachedActive })
          onCleanup(data.on("credential.switched", event => {
            if (event.data.integrationID === "openai") void refresh(true)
          }))
          const runs = watchQuotaRuns(data, async () => { await quotas.refreshBadge() }, id => id === sessionID)
          void refresh(false, { includeCreditExpiry: false })
          onCleanup(() => {
            runs.dispose()
            quotas.dispose()
            lifetime.abort()
            current = undefined
            setPending(undefined)
            if (popover?.matches(":popover-open")) popover.hidePopover()
          })

          async function refresh(force = false, { includeCreditExpiry = !!popover?.matches(":popover-open") }: RefreshOptions = {}) {
            if (current === scope) await quotas.refresh({ includeCreditExpiry, force })
          }
        })

        onMount(() => {
          const button = trigger.querySelector("button")
          if (button) {
            button.popoverTargetElement = popover
            createEffect(() => button.setAttribute("aria-label", `Show Codex usage: ${badge()}`))
          }
        })

        function onPopoverToggle(event: ToggleEvent) {
          if (event.target !== popover) return
          if (event.newState === "closed") {
            popoverRevision++
            for (const menu of popover.querySelectorAll<HTMLDetailsElement>("details[open]")) menu.open = false
            setFeedback({})
            setTransferStatus("")
            return
          }
          setNow(Date.now())
          const bounds = trigger.getBoundingClientRect()
          popover.style.setProperty("--codex-usage-top", `${bounds.bottom + 6}px`)
          popover.style.setProperty("--codex-usage-right", `${Math.max(8, innerWidth - bounds.right)}px`)
          void current?.refreshMenu()
        }

        function closeAccountMenu(event: MouseEvent) {
          if (event.currentTarget instanceof HTMLElement) event.currentTarget.closest(".codex-usage-account-menu")?.removeAttribute("open")
        }

        function dismissAccountMenu(event: PointerEvent) {
          const menu = popover.querySelector<HTMLDetailsElement>(".codex-usage-account-menu[open]")
          if (menu && event.target instanceof Node && !menu.contains(event.target)) menu.open = false
        }

        function beginAction(action: { creditID?: string; switchID?: string } = {}) {
          const scope = current
          if (!scope || pending()) return
          setPending(action)
          return { scope, finish: () => {
            if (pending() === action) setPending(undefined)
          } }
        }

        async function switchAccount(account: QuotaAccount) {
          if (account.active) return
          const action = beginAction({ switchID: account.id })
          if (!action) return
          const { scope } = action
          const label = account.label
          const revision = popoverRevision
          setFeedback(previous => ({ ...previous, [account.id]: undefined }))
          try {
            await input.session.server.client.rpc(quotaRpc).switchAccount({ id: account.id })
          } catch {
            if (current === scope && revision === popoverRevision) {
              setFeedback(previous => ({ ...previous, [account.id]: "Could not switch accounts. Try again." }))
            }
            return
          } finally {
            try { await scope.refresh(true) } finally { action.finish() }
          }
          if (current !== scope) return
          // An open native popover sits above the app's toast layer.
          if (revision === popoverRevision && popover.matches(":popover-open")) {
            popover.hidePopover()
          }
          ctx.toast.show({
            variant: "success",
            title: ctx.t("settings.providers.account.switched.title", { provider: "OpenAI" }),
            description: ctx.t("settings.providers.account.switched.description", { account: label }),
          })
        }

        function startLogin(account?: QuotaAccount) {
          const action = beginAction()
          if (!action) return
          const { scope } = action
          const { client } = input.session.server
          popover.hidePopover()
          runWithOwner(scope.owner, () => ctx.dialogs.open(dialog => {
            const [attempt, setAttempt] = createSignal<Awaited<ReturnType<typeof beginBrowserSignIn>>>()
            const [callback, setCallback] = createSignal("")
            const [busy, setBusy] = createSignal(false)
            const [error, setError] = createSignal("")
            const [expanded, setExpanded] = createSignal(!input.session.server.local)
            let redirectLabel: HTMLLabelElement | undefined
            const [accepted, setAccepted] = createSignal(false)
            const canSubmit = () => expanded() && !accepted() && !!callback().trim()
            let dismissed = false
            const active = () => !dismissed && current === scope
            onCleanup(() => {
              dismissed = true
              action.finish()
              const login = attempt()
              void login?.cancel()
              setCallback("")
            })

            async function connect() {
              if (!active() || busy() || attempt()) return
              setBusy(true)
              setError("")
              try {
                const login = await beginBrowserSignIn(client.integration.oauth, signInTarget(client, account))
                if (!active()) return login.cancel()
                setAttempt(login)
                ctx.system.openExternal(login.url)
              } catch {
                if (active()) setError("Could not open browser sign-in. Try again.")
              } finally { setBusy(false) }
            }
            onMount(() => void connect())
            type Login = Awaited<ReturnType<typeof beginBrowserSignIn>>
            function finish(login: Login, status: Awaited<ReturnType<Login["status"]>>) {
              if (!active() || attempt() !== login || status === "pending") return
              setAttempt(undefined)
              setCallback("")
              if (status !== "complete") {
                setError("Sign-in did not complete. Try again.")
                return
              }
              dialog.close()
              ctx.toast.show({ variant: "success", title: login.message() })
              void scope.refresh(true)
            }
            createEffect(() => {
              const login = attempt()
              if (login) onCleanup(login.watch(status => finish(login, status), () => {
                if (active()) setError("Could not check sign-in. Close and retry if it has expired.")
              }))
            })
            async function submit() {
              const login = attempt()
              if (!login?.paste || !canSubmit() || busy()) return
              setBusy(true)
              setError("")
              try {
                const { status, redirectRejected } = await login.submit(callback())
                if (!active() || attempt() !== login) return
                if (status === "pending" && redirectRejected) setError("Check the full redirect URL and try again.")
                else { setCallback(""); setAccepted(true) }
                finish(login, status)
              } catch {
                if (active() && attempt() === login) setError("Could not finish sign-in. Check the full redirect URL and try again.")
              } finally { setBusy(false) }
            }
            return <ui.Dialog title="Connect › OpenAI"
              footer={<Show when={attempt()} fallback={<ui.Button disabled={busy()} onClick={() => void connect()}>
                {busy() ? "Opening browser…" : "Try again"}
              </ui.Button>}>{login => <>
                <ui.Button variant="ghost" onClick={() => ctx.system.openExternal(login().url)}>Open browser</ui.Button>
                <ui.Button variant={canSubmit() ? "submit" : "neutral"} disabled={!canSubmit() || busy()}
                  busy={busy() || !canSubmit()} onClick={() => void submit()}>
                  {canSubmit() ? "Continue" : "Waiting for authorization"}
                </ui.Button>
              </>}</Show>}>
              <div class="codex-login">
                <div class="codex-login-crumb" aria-hidden="true">
                  <span>Connect</span><ui.Icon name="chevron-right" size="small" />
                  <span class="codex-openai-mark" /><strong>OpenAI</strong>
                </div>
                <p>Your browser opens so you can sign in to OpenAI. Come back here when you are done.</p>
                <Show when={attempt()?.paste}>
                  <div class="codex-login-remote">
                    <button type="button" aria-expanded={expanded()} disabled={busy() || accepted()} onClick={() => {
                      setExpanded(!expanded())
                      if (expanded()) queueMicrotask(() => redirectLabel?.querySelector("input")?.focus())
                    }}>
                      <ui.Icon name={expanded() ? "chevron-down" : "chevron-right"} size="small" />
                      Signing in from another device?
                    </button>
                    <Show when={expanded()}>
                      <p>If your browser can't reach the machine running OpenCode, paste the URL it was redirected to.</p>
                      <label ref={redirectLabel}>Redirect URL
                        <ui.TextInput label="Redirect URL" type="url" size="large" placeholder="http://127.0.0.1:…/callback?code=…"
                          value={callback()} disabled={busy() || accepted()} class="codex-redirect-input" invalid={!!error()}
                          onInput={value => { setCallback(value); setError("") }} onSubmit={() => void submit()} />
                      </label>
                    </Show>
                  </div>
                </Show>
                <Show when={error()}><p role="alert">{error()}</p></Show>
              </div>
            </ui.Dialog>
          }))
        }

        async function retire(account: QuotaAccount) {
          const candidate = accounts.find(row => row.id === account.replacementID)
          if (!candidate) return
          const action = beginAction()
          if (!action) return
          const { scope } = action
          const replacement = { ...candidate }
          const { client } = input.session.server
          popover.hidePopover()
          try {
            const confirmed = await runWithOwner(scope.owner, () => ctx.dialogs.confirm({ title: `Replace ${account.label}?`,
              description: `Keep ${replacement.description} and remove the old ${account.label} sign-in.`, confirm: "Replace sign-in", danger: true }))
            if (current !== scope) return
            if (!popover.matches(":popover-open")) trigger.querySelector("button")?.click()
            if (!confirmed) return
            await replaceSignIn(client, account.id, replacement)
            if (current === scope) setTransferStatus("Old sign-in replaced.")
          } catch {
            if (current === scope) setTransferStatus("Could not finish replacement. Check both accounts and retry.")
          } finally {
            try { await scope.refresh(true) } finally { action.finish() }
          }
        }

        async function manageAccount(account: QuotaAccount, action: "rename" | "remove") {
          const pendingAction = beginAction()
          if (!pendingAction) return
          const { scope } = pendingAction
          const { credential } = input.session.server.client
          const credentialID = account.id
          popover.hidePopover()
          let message = ""
          try {
            if (action === "rename") {
              const name = await runWithOwner(scope.owner, () => ctx.dialogs.prompt({
                title: "Rename account", value: account.label, submit: "Rename",
              }))
              if (current !== scope || name === undefined) return
              const label = name.trim()
              if (!label) { message = "Enter a name for the account."; return }
              if (label === account.label) return
              await credential.update({ credentialID, label })
              message = "Account renamed."
            } else {
              const confirmed = await runWithOwner(scope.owner, () => ctx.dialogs.confirm({
                title: `Remove ${account.label}?`,
                description: "This removes the saved sign-in from this OpenCode server.",
                confirm: "Remove account", danger: true,
              }))
              if (!confirmed || current !== scope) return
              await credential.remove({ credentialID })
              message = "Account removed."
            }
          } catch {
            message = action === "rename" ? "Could not rename the account." : "Could not remove the account."
          } finally {
            pendingAction.finish()
            if (current === scope) {
              if (popover.matches(":popover-open")) void scope.refresh(true)
              else trigger.querySelector("button")?.click()
              setTransferStatus(message)
            }
          }
        }

        async function useCredit(account: QuotaAccount) {
          const action = beginAction({ creditID: account.id })
          if (!action) return
          const { scope } = action
          const client = input.session.server.client
          let revision: number | undefined
          try {
            popover.hidePopover()
            const confirmed = await runWithOwner(scope.owner, () => ctx.dialogs.confirm({
              title: "Use a reset credit?",
              description: `Use 1 reset credit to reset Codex limits for ${account.label} now?`,
              confirm: "Use 1 credit",
              danger: true,
            }))
            if (current !== scope) return
            if (!popover.matches(":popover-open")) {
              const button = trigger.querySelector("button")
              button?.focus()
              button?.click()
            }
            if (!confirmed) return
            revision = popoverRevision
            setFeedback(previous => ({ ...previous, [account.id]: undefined }))
            const outcome = await redeemResetCredit(client, account)
            if (current === scope && revision === popoverRevision) {
              setFeedback(previous => ({ ...previous, [account.id]: outcomes[outcome] }))
            }
          } catch {
            if (revision !== popoverRevision || current !== scope) return
            setFeedback(previous => ({
              ...previous,
              [account.id]: "Could not confirm the reset. Check the refreshed limits before retrying.",
            }))
          } finally {
            try { if (revision !== undefined) await scope.refresh(true) } finally { action.finish() }
          }
        }

        const exportable = () => accounts.filter(account => account.exportable)

        function selectExport() {
          const scope = current
          const candidates = exportable().map(({ id, label, summary, description }) => ({ id, label, detail: summary ?? description }))
          if (!scope || pending() || !candidates.length) return
          popover.hidePopover()
          runWithOwner(scope.owner, () => ctx.dialogs.open(dialog => {
            const [checked, setChecked] = createSignal(new Set(candidates.map(account => account.id)))
            return <ui.Dialog title="Export accounts" footer={<>
              <ui.Button variant="ghost" onClick={dialog.close}>Cancel</ui.Button>
              <ui.Button variant="submit" disabled={!!pending() || !checked().size} onClick={() => {
                const ids = candidates.filter(account => checked().has(account.id)).map(account => account.id)
                if (current !== scope || !ids.length) return
                dialog.close()
                void transferAccount(ids)
              }}>Export</ui.Button>
            </>}>
              <p>Choose which accounts to save in one OpenCode JSON file.</p>
              <div class="codex-export-list">
                <For each={candidates}>{account => (
                  <label>
                    <input type="checkbox" checked={checked().has(account.id)} onChange={event => {
                      const next = new Set(checked())
                      if (event.currentTarget.checked) next.add(account.id)
                      else next.delete(account.id)
                      setChecked(next)
                    }} />
                    <span>{account.label}<Show when={account.detail}><small>{account.detail}</small></Show></span>
                  </label>
                )}</For>
              </div>
            </ui.Dialog>
          }))
        }

        async function transferAccount(selection?: string | string[]) {
          const action = beginAction()
          if (!action) return
          const { scope } = action
          const serverID = input.session.server.id
          setTransferStatus("")
          if (popover.matches(":popover-open")) popover.hidePopover()
          try {
            const ipc = ctx.main(accountTransferIpc)
            const result = selection
              ? await ipc.export(typeof selection === "string" ? { serverID, id: selection } : { serverID, ids: selection })
              : await ipc.import({ serverID })
            if (current !== scope) return
            if (result === "exported") {
              setTransferStatus(Array.isArray(selection) && selection.length > 1 ? `${selection.length} accounts exported.` : "Account JSON saved.")
            }
            if (typeof result === "object" && "saved" in result) {
              setTransferStatus(accountImportMessage(result))
              await scope.refresh(true)
            } else if (typeof result === "object") {
              setTransferStatus(exportErrors[result.reason])
            }
          } catch {
            if (current !== scope) return
            setTransferStatus(selection ? exportErrors.unavailable : "Could not import the backup.")
          } finally {
            action.finish()
            if (current === scope && !popover.matches(":popover-open")) {
              const button = trigger.querySelector("button")
              button?.focus()
              button?.click()
            }
          }
        }

        return (
          <>
            <span ref={trigger} class="codex-usage-trigger">
              <ui.Button variant="ghost" size="small">
                <span class="codex-usage-label">{badge()}</span> <span aria-hidden="true">▾</span>
              </ui.Button>
            </span>
            <section ref={popover} popover="auto" aria-label="Codex Usage" class="codex-usage"
              on:beforetoggle={onPopoverToggle} on:pointerdown={dismissAccountMenu}>
              <header class="codex-usage-row">
                <h2>{usageTitle(accounts, now())}</h2>
                <Show when={!empty()}>
                  <ui.IconButton icon="arrow-up-right" variant="ghost" size="small" label="Open token usage sidebar"
                    onClick={() => {
                      popover.hidePopover()
                      ctx.layout.open(`${ctx.id}:${analytics.id}`, input.session)
                    }} />
                  <details name={accountMenuGroup} class="codex-usage-account-menu codex-usage-header-menu">
                    <summary aria-label="Codex Usage actions">⋯</summary>
                    <div class="codex-usage-menu-items">
                      <ui.Button variant="ghost" size="small" disabled={!!pending()} onClick={event => {
                        closeAccountMenu(event)
                        startLogin()
                      }}>Add account</ui.Button>
                      <ui.Button variant="ghost" size="small" disabled={!!pending()} onClick={event => {
                        closeAccountMenu(event)
                        void transferAccount()
                      }}>Import accounts</ui.Button>
                      <ui.Button variant="ghost" size="small" disabled={!!pending() || !exportable().length} onClick={event => {
                        closeAccountMenu(event)
                        selectExport()
                      }}>Export all</ui.Button>
                    </div>
                  </details>
                </Show>
              </header>
              <Show when={transferStatus()}><p role="status">{transferStatus()}</p></Show>
              <For each={accounts}>
                {account => {
                  const id = account.id
                    const windows = () => quotaWindows(account)
                  return (
                    <div class="codex-usage-account">
                      <div class="codex-usage-row">
                        <div class="codex-usage-account-name">
                          <h3>{account.label}</h3>
                          <Show when={account.active}><small class="codex-usage-active">Active</small></Show>
                        </div>
                        <div class="codex-usage-account-actions">
                          <Show when={pending()?.switchID === id}><small role="status">Switching…</small></Show>
                          <Show when={account.state === "ready"}>
                            <Show when={account.observed ?? account.windows[0]?.observed}>{observed =>
                              <small title={new Date(observed()).toLocaleString()}>Last checked {checkedTime(observed())}</small>}
                            </Show>
                          </Show>
                          <details class="codex-usage-account-menu" name={accountMenuGroup}>
                            <summary aria-label={`Actions for ${account.label}`}>⋯</summary>
                            <div class="codex-usage-menu-items">
                              <Show when={account.state === "ready"}>
                                <Show when={!account.active}>
                                  <ui.Button variant="ghost" size="small" disabled={!!pending()} onClick={event => {
                                    closeAccountMenu(event)
                                    void switchAccount(account)
                                  }}>Switch to this account</ui.Button>
                                </Show>
                                <ui.Button variant="ghost" size="small" disabled={!!pending()} onClick={event => {
                                  closeAccountMenu(event)
                                  void transferAccount(account.id)
                                }}>Export account</ui.Button>
                              </Show>
                              <ui.Button variant="ghost" size="small" disabled={!!pending()} onClick={event => {
                                closeAccountMenu(event)
                                void manageAccount({ ...account }, "rename")
                              }}>Rename</ui.Button>
                              <ui.Button variant="ghost" size="small" disabled={!!pending()} onClick={event => {
                                closeAccountMenu(event)
                                void manageAccount({ ...account }, "remove")
                              }}>Remove</ui.Button>
                            </div>
                          </details>
                        </div>
                      </div>
                      <Show when={account.summary ?? account.description}>{text => <small>{text()}</small>}</Show>
                      <Show when={account.state !== "ready"}>
                        <ui.Button size="small" disabled={!!pending()} onClick={() => startLogin(account)}>Reconnect</ui.Button>
                      </Show>
                      <Show when={account.replacementID}>
                        <ui.Button size="small" disabled={!!pending()} onClick={() => void retire({ ...account })}>Verify and replace old sign-in</ui.Button>
                      </Show>
                      <Show when={account.state === "ready"}>
                          <Show when={windows().short}>
                            {window => <UsageWindow name={`${windows().name} window`} window={window()} now={now()} />}
                         </Show>
                          <Show when={windows().weekly} fallback={<small>Weekly limit unavailable</small>}>
                           {window => <UsageWindow name="Weekly" window={window()} now={now()} />}
                         </Show>
                         <div class="codex-usage-row codex-usage-credits">
                           <span>Reset credits: {account.resetCredits ?? "N/A"}</span>
                            <Show when={(account.resetCredits ?? 0) > 0 || pending()?.creditID === id}>
                              <ui.Button size="small" disabled={!!pending()} busy={pending()?.creditID === id} onClick={() => void useCredit({ ...account })}>
                                {pending()?.creditID === id ? "Using credit…" : "Use a reset credit"}
                             </ui.Button>
                           </Show>
                         </div>
                         <Show when={account.creditExpiry}>{expiry =>
                           <small>Next credit expires: {new Date(expiry()).toLocaleString()}</small>}
                         </Show>
                       </Show>
                      <Show when={feedback()[id]}><p role="status">{feedback()[id]}</p></Show>
                    </div>
                  )
                }}
              </For>
              <Show when={status()}>
                <div class="codex-usage-status" role="status">
                   <Show when={status() === loadingLimits}><ui.Loader size="small" /></Show>
                   {status()}
                   <Show when={loadError()}>
                     <ui.Button size="small" disabled={!!pending()} onClick={() => void current?.refreshMenu()}>Retry</ui.Button>
                   </Show>
                 </div>
              </Show>
              <Show when={empty()}>
                <div class="codex-usage-empty-actions">
                  <ui.Button variant="submit" size="small" disabled={!!pending()} onClick={() => startLogin()}>Add account</ui.Button>
                  <ui.Button size="small" disabled={!!pending()} onClick={() => void transferAccount()}>Import accounts</ui.Button>
                </div>
              </Show>
            </section>
          </>
        )
      },
    })
  },
})
