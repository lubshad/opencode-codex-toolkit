import { Plugin, Slot, Style } from "@opencode/plugin/gui"
import { redeemResetCredit, replaceSignIn } from "./account-operations"
import { createEffect, createSignal, For, getOwner, onCleanup, onMount, runWithOwner, Show } from "solid-js"
import { createStore, reconcile } from "solid-js/store"
import { accountTransferIpc, setupAccountTransferDesktop } from "./account-transfer-desktop"
import { exportErrors, inactiveImportRequired } from "./export-errors"
import { watchQuotaRuns } from "./quota-run-refresh"
import { quotaBadge, quotaWindows, remaining as quotaRemaining, resetTime } from "./rune/quota-display.js"
import { quotaRefresh } from "./rune/quota-refresh.js"
import { beginBrowserSignIn } from "./browser-sign-in"
import { quotaRpc, type QuotaAccount, type QuotaStatus, type ResetWindow } from "./quota-rpc"
import styles from "./quota-header.css?inline"

function resetLabel(reset: number | null) {
  const time = resetTime(reset, Date.now())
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

function UsageWindow(props: { name: string; window: ResetWindow }) {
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
      <div>{resetLabel(props.window.reset)}</div>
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

export default Plugin.define({
  main: setupAccountTransferDesktop,
  setup(ctx) {
    const ui = ctx.ui
    ctx.add(Style, styles)
    ctx.add(Slot, {
      at: "session.header",
      render(input) {
        let trigger!: HTMLSpanElement
        let popover!: HTMLElement
        const accountMenuGroup = `codex-account-${crypto.randomUUID()}`
        let popoverRevision = 0
        const [accounts, setAccounts] = createStore<QuotaAccount[]>([])
        const [status, setStatus] = createSignal("Loading Codex limits…")
        const [loginBusy, setLoginBusy] = createSignal(false)
        const [pending, setPending] = createSignal<Record<string, "credit" | undefined>>({})
        const [feedback, setFeedback] = createSignal<Record<string, string | undefined>>({})
        const [transferBusy, setTransferBusy] = createSignal(false)
        const [switching, setSwitching] = createSignal<string>()
        const [transferStatus, setTransferStatus] = createSignal("")
        const [activeAccount, setActiveAccount] = createSignal<QuotaAccount>()
        const badge = () => quotaBadge(activeAccount())

        type RefreshOptions = { activeOnly?: boolean; includeCreditExpiry?: boolean }
        let current: { refresh(force?: boolean, options?: RefreshOptions): Promise<void>; owner: NonNullable<ReturnType<typeof getOwner>> } | undefined
        createEffect(() => {
          if (!input.active) return
          const { id: sessionID, server } = input.session
          const { client, data } = server
          const scope = { refresh, owner: getOwner()! }
          current = scope
          setAccounts([])
          setActiveAccount(undefined)
          setStatus("Loading Codex limits…")
          const quotas = quotaRefresh(input => client.rpc(quotaRpc).status({
            activeOnly: input.activeOnly, includeCreditExpiry: input.includeCreditExpiry,
          }) as Promise<QuotaStatus>, snapshot => {
            setActiveAccount(snapshot.active)
            if (snapshot.accounts) setAccounts(reconcile(snapshot.accounts))
            setStatus(snapshot.error ? "Codex limits unavailable" : snapshot.accounts?.length ? "" : "No saved ChatGPT accounts")
            runs.observed(snapshot.refreshAfterMs)
          })
          onCleanup(data.on("credential.switched", event => {
            if (event.data.integrationID === "openai") void refresh(true)
          }))
          const runs = watchQuotaRuns(data, () => refresh(false, { activeOnly: true, includeCreditExpiry: false }), id => id === sessionID)
          void refresh()
          onCleanup(() => {
            runs.dispose()
            quotas.dispose()
            current = undefined
            if (popover?.matches(":popover-open")) popover.hidePopover()
          })

          async function refresh(force = false, { activeOnly = false, includeCreditExpiry = !!popover?.matches(":popover-open") }: RefreshOptions = {}) {
            if (current === scope) await quotas.refresh({ activeOnly, includeCreditExpiry, force })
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
          const bounds = trigger.getBoundingClientRect()
          popover.style.setProperty("--codex-usage-top", `${bounds.bottom + 6}px`)
          popover.style.setProperty("--codex-usage-right", `${Math.max(8, innerWidth - bounds.right)}px`)
          // beforetoggle runs before the opening popover matches :popover-open.
          void current?.refresh(true, { includeCreditExpiry: event.newState === "open" })
        }

        function closeAccountMenu(event: MouseEvent) {
          if (event.currentTarget instanceof HTMLElement) event.currentTarget.closest("details")?.removeAttribute("open")
        }

        async function switchAccount(account: QuotaAccount) {
          const scope = current
          if (!scope || switching() || account.active) return
          const label = account.label
          const revision = popoverRevision
          setSwitching(account.id)
          setFeedback(previous => ({ ...previous, [account.id]: undefined }))
          try {
            await input.session.server.client.rpc(quotaRpc).switchAccount({ id: account.id })
          } catch {
            if (current === scope && revision === popoverRevision) {
              setFeedback(previous => ({ ...previous, [account.id]: "Could not switch accounts. Try again." }))
            }
            return
          } finally {
            await scope.refresh(true)
            setSwitching(undefined)
          }
          // An open native popover sits above the app's toast layer.
          if (current === scope && revision === popoverRevision && popover.matches(":popover-open")) {
            popover.hidePopover()
          }
          ctx.toast.show({
            variant: "success",
            title: ctx.t("settings.providers.account.switched.title", { provider: "OpenAI" }),
            description: ctx.t("settings.providers.account.switched.description", { account: label }),
          })
        }

        function startLogin(account?: QuotaAccount) {
          const scope = current
          if (!scope || loginBusy()) return
          const oauth = input.session.server.client.integration.oauth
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
              const login = attempt()
              void login?.cancel()
              setCallback("")
            })

            async function connect() {
              if (!active() || busy() || attempt()) return
              setBusy(true)
              setError("")
              try {
                const login = await beginBrowserSignIn(oauth, account?.label)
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
              ctx.toast.show({ variant: "success", title: account ? "Account reconnected" : "Account added" })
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
          const scope = current
          const candidate = accounts.find(row => row.id === account.replacementID)
          if (!scope || !candidate || loginBusy()) return
          const replacement = { ...candidate }
          const { client } = input.session.server
          popover.hidePopover()
          const confirmed = await runWithOwner(scope.owner, () => ctx.dialogs.confirm({ title: `Replace ${account.label}?`,
            description: `Keep ${replacement.description} and remove the old ${account.label} sign-in.`, confirm: "Replace sign-in", danger: true }))
          if (current !== scope) return
          if (!popover.matches(":popover-open")) trigger.querySelector("button")?.click()
          if (!confirmed) return
          setLoginBusy(true)
          try {
            await replaceSignIn(client, account.id, replacement)
            setTransferStatus("Old sign-in replaced.")
          } catch { setTransferStatus("Could not finish replacement. Check both accounts and retry.") }
          finally { setLoginBusy(false); await scope.refresh(true) }
        }

        async function useCredit(account: QuotaAccount) {
          const scope = current
          if (!scope || pending()[account.id]) return
          const client = input.session.server.client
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
          if (!confirmed || pending()[account.id]) return

          const revision = popoverRevision
          setPending(previous => ({ ...previous, [account.id]: "credit" }))
          setFeedback(previous => ({ ...previous, [account.id]: undefined }))
          try {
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
            await current?.refresh(true)
            setPending(previous => ({ ...previous, [account.id]: undefined }))
          }
        }

        async function transferAccount(account?: QuotaAccount) {
          const scope = current
          if (!scope || transferBusy()) return
          const serverID = input.session.server.id
          setTransferBusy(true)
          setTransferStatus("")
          popover.hidePopover()
          try {
            const ipc = ctx.main(accountTransferIpc)
            const result = account ? await ipc.export({ serverID, id: account.id }) : await ipc.import({ serverID })
            if (current !== scope) return
            if (result === "exported") setTransferStatus("Account JSON saved.")
            if (result === "imported") setTransferStatus("Browser account imported and selected for chat.")
            if (result === "relink") setTransferStatus("Older account imported. Reconnect it with Codex browser (legacy) to use it.")
            if (result === "relinkActive") setTransferStatus("OpenCode selected the imported older sign-in. Reconnect it or select another account.")
            if (!account && result !== "cancelled") await scope.refresh(true)
          } catch (error) {
            const message = error instanceof Error ? error.message : ""
            const friendly = [
              ...Object.values(exportErrors),
              inactiveImportRequired,
              "Account transfer requires HTTPS or a local connection.",
              "Could not save the backup. Choose a new file in a writable folder.",
              "Choose an OpenCode JSON export containing one ChatGPT account.",
              "The source account is already on this server.",
              "OpenCode could not save the imported sign-in.",
              "Sign-in imported, but its name could not be updated. Retry the import.",
              "Sign-in imported, but could not be selected for chat. Select it from Codex Usage and try again.",
            ].find(text => message.endsWith(text))
            setTransferStatus(friendly ?? (account ? "Could not export this account." : "Could not import the backup."))
          } finally {
            setTransferBusy(false)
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
            <section ref={popover} popover="auto" aria-label="Codex Usage" class="codex-usage" on:beforetoggle={onPopoverToggle}>
              <header class="codex-usage-row">
                <h2>Codex Usage</h2>
                <div class="codex-usage-toolbar" role="group" aria-label="Account actions">
                  <ui.Button variant="contrast" size="small" disabled={loginBusy()} onClick={() => startLogin()}>Add account</ui.Button>
                  <ui.Button variant="ghost" size="small" disabled={transferBusy()} onClick={() => void transferAccount()}>
                    Import account
                  </ui.Button>
                </div>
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
                          <Show when={switching() === id}><small role="status">Switching…</small></Show>
                          <Show when={account.state === "ready"}>
                            <Show when={account.observed ?? account.windows[0]?.observed}>{observed =>
                              <small title={new Date(observed()).toLocaleString()}>Last checked {checkedTime(observed())}</small>}
                            </Show>
                            <details class="codex-usage-account-menu" name={accountMenuGroup}>
                              <summary aria-label={`Actions for ${account.label}`}>⋯</summary>
                              <div class="codex-usage-menu-items">
                                <Show when={!account.active}>
                                  <ui.Button variant="ghost" size="small" disabled={!!switching()} onClick={event => {
                                    closeAccountMenu(event)
                                    void switchAccount(account)
                                  }}>Switch to this account</ui.Button>
                                </Show>
                                <ui.Button variant="ghost" size="small" disabled={transferBusy()} onClick={event => {
                                  closeAccountMenu(event)
                                  void transferAccount({ ...account })
                                }}>Export account</ui.Button>
                              </div>
                            </details>
                          </Show>
                        </div>
                      </div>
                      <Show when={account.summary ?? account.description}>{text => <small>{text()}</small>}</Show>
                      <Show when={account.state !== "ready"}>
                        <ui.Button size="small" disabled={loginBusy()} onClick={() => startLogin(account)}>Reconnect</ui.Button>
                      </Show>
                      <Show when={account.replacementID}>
                        <ui.Button size="small" disabled={loginBusy()} onClick={() => void retire({ ...account })}>Verify and replace old sign-in</ui.Button>
                      </Show>
                      <Show when={account.state === "ready"}>
                          <Show when={windows().short}>
                            {window => <UsageWindow name={`${windows().name} window`} window={window()} />}
                         </Show>
                          <Show when={windows().weekly} fallback={<small>Weekly limit unavailable</small>}>
                           {window => <UsageWindow name="Weekly" window={window()} />}
                         </Show>
                         <div class="codex-usage-row codex-usage-credits">
                           <span>Reset credits: {account.resetCredits ?? "N/A"}</span>
                           <Show when={account.state === "ready" && ((account.resetCredits ?? 0) > 0 || pending()[id] === "credit")}>
                             <ui.Button size="small" busy={pending()[id] === "credit"} onClick={() => void useCredit({ ...account })}>
                               {pending()[id] === "credit" ? "Using credit…" : "Use a reset credit"}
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
                  <Show when={status() === "Loading Codex limits…"}><ui.Loader size="small" /></Show>
                  {status()}
                </div>
              </Show>
            </section>
          </>
        )
      },
    })
  },
})
