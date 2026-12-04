import { Plugin, Slot, Style } from "@opencode/plugin/gui"
import { createEffect, createSignal, For, getOwner, onCleanup, onMount, runWithOwner, Show } from "solid-js"
import { createStore, reconcile } from "solid-js/store"
import { accountTransferIpc, setupAccountTransferDesktop } from "./account-transfer-desktop"
import { exportErrors } from "./export-errors"
import { pollQuotaSignIn } from "./quota-refresh"
import { passphraseHint, validPassphrase } from "./transfer-passphrase"
import { quotaRpc, type QuotaAccount, type QuotaStatus, type ResetWindow } from "./quota-rpc"
import styles from "./quota-header.css?inline"

function weeklyWindow(account?: QuotaAccount) {
  return account?.windows.find(window => window.minutes === 10080)
}

function shortWindow(account: QuotaAccount) {
  return account.windows.filter(window => window.minutes < 10080)
    .sort((a, b) => a.minutes - b.minutes)[0]
}

function windowDuration(minutes: number) {
  return minutes % 60 === 0 ? `${minutes / 60}h` : `${minutes}m`
}

function resetLabel(reset: number | null) {
  if (reset == null) return "Reset time unavailable"
  const minutes = Math.ceil((reset - Date.now()) / 60_000)
  if (minutes <= 0) return "Reset time passed · awaiting update"
  if (minutes < 60) return `Resets in ${minutes}m`
  const hours = Math.floor(minutes / 60)
  const duration = hours < 24
    ? `${hours}h ${minutes % 60}m`
    : `${Math.floor(hours / 24)}d ${hours % 24}h`
  return `Resets in ${duration}`
}

function UsageWindow(props: { name: string; window: ResetWindow }) {
  const remaining = () => props.window.remaining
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
      <small>{props.window.source} · observed {new Date(props.window.observed).toLocaleString()}</small>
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
        const retryKeys = new Map<string, string>()
        const badge = () => {
          const account = accounts.find(account => account.active)
          if (!account) return "Codex Usage"
          const label = `Codex · ${account.label}`
          const window = account.windows.filter(window => window.remaining != null)
            .sort((a, b) => a.minutes - b.minutes)[0]
          if (!window) return label
          const name = window.minutes === 10080 ? "Weekly" : windowDuration(window.minutes)
          return `${label} · ${name} ${window.remaining}%`
        }

        let current: { refresh(force?: boolean): Promise<void>; owner: NonNullable<ReturnType<typeof getOwner>> } | undefined
        createEffect(() => {
          if (!input.active) return
          const { id: sessionID, server } = input.session
          const { client, data } = server
          let loading: "all" | "active" | undefined
          let revision = 0
          let usedOpenAI = false
          const scope = { refresh, owner: getOwner()! }
          current = scope
          setAccounts([])
          setStatus("Loading Codex limits…")
          onCleanup(data.on("credential.switched", event => {
            if (event.data.integrationID === "openai") void refresh(true)
          }))
          onCleanup(data.on("session.execution.started", event => {
            if (event.data.sessionID === sessionID) usedOpenAI = false
          }))
          onCleanup(data.on("session.step.started", event => {
            if (event.data.sessionID === sessionID && event.data.model.providerID === "openai") usedOpenAI = true
          }))
          onCleanup(data.on("session.execution.succeeded", event => {
            if (event.data.sessionID !== sessionID || !usedOpenAI) return
            usedOpenAI = false
            void refresh(false, true)
          }))
          void refresh()
          onCleanup(() => {
            current = undefined
            if (popover?.matches(":popover-open")) popover.hidePopover()
          })

          async function refresh(force = false, activeOnly = false) {
            if (current !== scope || (!force && loading && (loading === "all" || activeOnly))) return
            const request = ++revision
            loading = activeOnly ? "active" : "all"
            try {
              const result = await client.rpc(quotaRpc).status(activeOnly ? { activeOnly } : {}) as QuotaStatus
              if (current !== scope || request !== revision) return
              if (activeOnly) {
                const [updated] = result.accounts
                if (updated) setAccounts(account => account.id === updated.id && account.active, updated)
                return
              }
              setAccounts(reconcile(result.accounts))
              setStatus(result.accounts.length ? "" : "No saved ChatGPT accounts")
            } catch {
              if (current !== scope || request !== revision || activeOnly) return
              setAccounts([])
              setStatus("Codex limits unavailable")
            } finally {
              if (request === revision) loading = undefined
            }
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
          void current?.refresh()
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
          const integrationID = "openai"
          popover.hidePopover()
          runWithOwner(scope.owner, () => ctx.dialogs.open(dialog => {
            const [attempt, setAttempt] = createSignal<{ attemptID: string; url: string; paste?: boolean }>()
            const [callback, setCallback] = createSignal("")
            const [busy, setBusy] = createSignal(false)
            const [error, setError] = createSignal("")
            let dismissed = false
            let checking = false
            const active = () => !dismissed && current === scope
            const cancel = (attemptID: string) => void oauth.cancel({ integrationID, attemptID }).catch(() => {})
            onCleanup(() => {
              dismissed = true
              const login = attempt()
              if (login) cancel(login.attemptID)
              setCallback("")
            })

            async function connect() {
              if (!active() || busy() || attempt()) return
              setBusy(true)
              setError("")
              try {
                const { data } = await oauth.connect({ integrationID, methodID: "chatgpt-browser",
                  ...(account ? { label: `${account.label} (browser)` } : {}) })
                if (!active()) return cancel(data.attemptID)
                setAttempt(data)
                ctx.system.openExternal(data.url)
              } catch {
                if (active()) setError("Could not open browser sign-in. Try again.")
              } finally { setBusy(false) }
            }
            onMount(() => void connect())
            async function checkStatus() {
              const login = attempt()
              if (!login || checking || !active()) return
              checking = true
              try {
                const { data } = await oauth.status({ integrationID, attemptID: login.attemptID })
                if (!active() || attempt() !== login || data.status === "pending") return
                setAttempt(undefined)
                setCallback("")
                if (data.status !== "complete") {
                  setError("Sign-in did not complete. Try again.")
                  return
                }
                dialog.close()
                ctx.toast.show({ variant: "success", title: account ? "Account reconnected" : "Account added" })
                void scope.refresh(true)
              } catch {
                if (active()) setError("Could not check sign-in. Close and retry if it has expired.")
              } finally { checking = false }
            }
            pollQuotaSignIn(() => !!attempt(), () => void checkStatus())
            async function submit() {
              const login = attempt()
              if (!login?.paste || !callback().trim() || busy()) return
              setBusy(true)
              setError("")
              try {
                await oauth.complete({ integrationID, attemptID: login.attemptID, code: callback().trim() })
                setCallback("")
                await checkStatus()
              } catch {
                if (active() && attempt() === login) setError("Could not finish sign-in. Check the full redirect URL and try again.")
              } finally { setBusy(false) }
            }
            return <ui.Dialog title="Connect › OpenAI"
              description="Your browser opens so you can sign in to OpenAI. Come back here when you are done."
              footer={<Show when={attempt()} fallback={<ui.Button disabled={busy()} onClick={() => void connect()}>
                {busy() ? "Opening browser…" : "Try again"}
              </ui.Button>}>{login => <>
                <ui.Button variant="ghost" onClick={() => ctx.system.openExternal(login().url)}>Open browser</ui.Button>
                <ui.Button disabled={!callback().trim() || busy()} busy={busy() || !callback().trim()} onClick={() => void submit()}>
                  {callback().trim() ? "Submit redirect URL" : "Waiting for authorization"}
                </ui.Button>
              </>}</Show>}>
              <Show when={attempt()?.paste}>
                <details class="codex-login-remote">
                  <summary>Signing in from another device?</summary>
                  <p>If your browser can’t reach the machine running OpenCode, paste the full URL it was redirected to.</p>
                  <label>Redirect URL
                    <ui.TextInput label="Redirect URL" type="url" size="large" placeholder="http://localhost:1457/auth/callback?code=…"
                      value={callback()} disabled={busy()} onInput={value => { setCallback(value); setError("") }} onSubmit={() => void submit()} />
                  </label>
                </details>
              </Show>
              <Show when={error()}><p role="alert">{error()}</p></Show>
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
            const latest = await client.rpc(quotaRpc).accounts({}) as QuotaAccount[]
            const old = latest.find(row => row.id === account.id)
            if (!old || old.replacementID !== replacement.id || !latest.some(row => row.id === replacement.id && row.identity === replacement.identity))
              throw new Error("Replacement changed")
            await client.credential.update({ credentialID: replacement.id, label: old.label })
            if (old.active) await client.credential.activate({ credentialID: replacement.id })
            await client.credential.remove({ credentialID: old.id })
            setTransferStatus("Old sign-in replaced.")
          } catch { setTransferStatus("Could not finish replacement. Check both accounts and retry.") }
          finally { setLoginBusy(false); await scope.refresh(true) }
        }

        async function useCredit(account: QuotaAccount) {
          const scope = current
          if (!scope || pending()[account.id]) return
          const rpc = input.session.server.client.rpc(quotaRpc)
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
          const key = retryKeys.get(account.id) ?? crypto.randomUUID()
          retryKeys.set(account.id, key)
          setPending(previous => ({ ...previous, [account.id]: "credit" }))
          setFeedback(previous => ({ ...previous, [account.id]: undefined }))
          try {
            const result = await rpc.redeem({ id: account.id, identity: account.identity, idempotencyKey: key }) as { outcome: string }
            if (current === scope && revision === popoverRevision) {
              setFeedback(previous => ({ ...previous, [account.id]: outcomes[result.outcome] }))
            }
            retryKeys.delete(account.id)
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
            const bundle = account ? null : await ipc.chooseBackup({})
            if ((!account && bundle === null) || current !== scope) return
            const result = await new Promise<string>((resolve, reject) => runWithOwner(scope.owner, () => {
              onCleanup(() => resolve("cancelled"))
              ctx.dialogs.open(dialog => {
                const [pass, setPass] = createSignal("")
                const [confirmation, setConfirmation] = createSignal("")
                const [error, setError] = createSignal<"length" | "match" | "unlock">()
                const [busy, setBusy] = createSignal(false)
                let dismissed = false
                onCleanup(() => {
                  dismissed = true
                  setPass("")
                  setConfirmation("")
                  setError(undefined)
                  if (!busy()) resolve("cancelled")
                })
                async function submit() {
                  if (busy() || current !== scope) return
                  if (!validPassphrase(pass())) return setError("length")
                  if (account && pass() !== confirmation()) return setError("match")
                  setError(undefined)
                  setBusy(true)
                  try {
                    const outcome = account
                      ? await ipc.export({ serverID, id: account.id, passphrase: pass() })
                      : await ipc.import({ serverID, bundle: bundle!, passphrase: pass() })
                    resolve(outcome)
                    dialog.close()
                  } catch (err) {
                    if (!dismissed && !account && err instanceof Error && err.message.endsWith("Check the file and passphrase.")) {
                      setError("unlock")
                    } else {
                      reject(err)
                      dialog.close()
                    }
                  } finally {
                    setBusy(false)
                  }
                }
                return <ui.Dialog title={account ? "Protect the account backup" : "Unlock account backup"}
                  description={account ? `The backup for ${account.label} contains a live Codex browser sign-in.` : "Enter the backup passphrase. The imported account will be selected for chat across this server’s sessions."}
                  footer={<>
                    <ui.Button disabled={busy()} onClick={dialog.close}>Cancel</ui.Button>
                    <ui.Button variant="contrast" busy={busy()} onClick={() => void submit()}>{account ? "Choose save location" : "Import account"}</ui.Button>
                  </>}>
                  <div class="codex-passphrase-fields">
                    <label>Passphrase
                      <ui.TextInput label="Passphrase" type="password" size="large" autofocus value={pass()} disabled={busy()}
                        invalid={error() === "length" || error() === "unlock"}
                        onInput={v => { setPass(v); setError(undefined) }} onSubmit={() => void submit()} />
                    </label>
                    <small role={error() === "length" ? "alert" : undefined}>{passphraseHint}</small>
                    <Show when={error() === "unlock"}><small role="alert">Could not unlock this backup. Check the passphrase and try again.</small></Show>
                    <Show when={account}>
                      <label>Confirm passphrase
                        <ui.TextInput label="Confirm passphrase" type="password" size="large" value={confirmation()} disabled={busy()}
                          invalid={error() === "match"} onInput={v => { setConfirmation(v); setError(undefined) }} onSubmit={() => void submit()} />
                      </label>
                      <Show when={error() === "match"}><small role="alert">The passphrases don’t match.</small></Show>
                    </Show>
                  </div>
                </ui.Dialog>
              })
            }))
            if (current !== scope) return
            if (result === "exported") setTransferStatus("Encrypted account backup saved.")
            if (result === "imported") setTransferStatus("Browser account imported and selected for chat.")
            if (result === "relink") setTransferStatus("Older account imported. Reconnect it with Codex browser (legacy) to use it.")
            if (!account && result !== "cancelled") await scope.refresh(true)
          } catch (error) {
            const message = error instanceof Error ? error.message : ""
            const friendly = [
              ...Object.values(exportErrors),
              "Account transfer requires HTTPS or a local connection.",
              "Could not save the backup. Choose a new file in a writable folder.",
              "Could not open the backup. Check the file and passphrase.",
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
              <div class="codex-usage-row">
                <h2>Codex Usage</h2>
                <ui.Button variant="contrast" size="small" disabled={loginBusy()} onClick={() => startLogin()}>Add account</ui.Button>
                <ui.Button variant="ghost" size="small" disabled={transferBusy()} onClick={() => void transferAccount()}>
                  Import account
                </ui.Button>
              </div>
              <Show when={transferStatus()}><p role="status">{transferStatus()}</p></Show>
              <For each={accounts}>
                {account => {
                  const id = account.id
                  const weekly = () => weeklyWindow(account)
                  const short = () => shortWindow(account)
                  return (
                    <div class="codex-usage-account">
                      <div class="codex-usage-row">
                        <h3>{account.label}</h3>
                        <div class="codex-usage-account-actions">
                          <Show when={account.active}><small>Active</small></Show>
                          <Show when={switching() === id}><small role="status">Switching…</small></Show>
                          <Show when={account.state === "ready"}>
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
                         <Show when={short()}>
                           {window => <UsageWindow name={`${windowDuration(window().minutes)} window`} window={window()} />}
                         </Show>
                         <Show when={weekly()} fallback={<small>Weekly limit unavailable</small>}>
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
