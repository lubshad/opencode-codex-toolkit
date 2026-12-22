import { Plugin } from "@opencode/plugin/tui"
import { createMemo, createSignal, For, Show } from "solid-js"
import { useTerminalDimensions } from "@opentui/solid"
import type { ScrollBoxRenderable } from "@opentui/core"
import { quotaRpc, type QuotaAccount, type QuotaStatus } from "../quota/rpc"
import { accountDetails, actions, footerBadge } from "./display"
import { accountActions } from "./actions"
import { pickAccount, usageActions } from "./picker"
import { watchQuotaRuns } from "../quota/run-refresh"
import { quotaRefresh } from "../../rune/quota-refresh.js"
import { AccountExportError } from "../accounts/export-errors"
import { accountImportMessage } from "../accounts/workflows"

const detailsWidth = 60 // OpenCode's medium dialog.
const detailsPadding = 2

function details(ctx: Plugin.Context, account: QuotaAccount, latest: () => QuotaAccount | undefined) {
  const { dialog } = ctx.ui
  const options = actions(account).map(value => ({ name: value, value, description: "" }))
  return new Promise<string | undefined>(resolve => {
    function DetailsContent() {
      const view = createMemo(() => accountDetails(latest() ?? account))
      const size = useTerminalDimensions()
      const theme = () => ctx.theme.surface("dialog")
      const [contentHeight, setContentHeight] = createSignal(1)
      const width = () => Math.max(1, Math.min(detailsWidth, size().width - 2) - detailsPadding * 2)
      const inline = () => width() >= 54
      const divider = () => "─".repeat(width())
      let scroll: ScrollBoxRenderable | undefined
      const height = () => Math.max(1, Math.min(contentHeight(), size().height - options.length - 8))
      const overflowing = () => contentHeight() > height()
      ctx.keymap.layer(() => ({ mode: "global", commands: overflowing() ? [
        { bind: "pageup", run: () => scroll?.scrollBy(-height()) },
        { bind: "pagedown", run: () => scroll?.scrollBy(height()) },
      ] : [] }))
      return (
        <box flexDirection="column" paddingX={detailsPadding} paddingY={1}>
          <scrollbox ref={el => { scroll = el }} height={height()} scrollbarOptions={{ visible: false }}>
            <box width="100%" flexDirection="column" flexShrink={0}
              onSizeChange={function () { setContentHeight(this.height) }}>
              <box flexDirection="column" backgroundColor={theme().background.raised.base}>
                <box flexDirection={inline() ? "row" : "column"} gap={inline() ? 1 : 0}>
                   <text flexGrow={1} flexShrink={1} minWidth={0} wrapMode="char" fg={theme().text.base}><b>{view().title}</b></text>
                   <Show when={view().checked}>
                     <text fg={theme().text.muted}>{view().checked}</text>
                  </Show>
                </box>
                 <Show when={view().subtitle}>
                   <text wrapMode="char" fg={theme().text.muted}>{view().subtitle}</text>
                </Show>
              </box>
               <Show when={view().quota.length}>
                <box marginTop={1} flexDirection="column">
                   <For each={view().quota}>{row => (
                    <box flexDirection={inline() ? "row" : "column"} gap={inline() ? 1 : 0}>
                      <box flexDirection="row" gap={1}>
                        <text width={7} fg={theme().text.base}><b>{row.name}</b></text>
                        <Show when={width() >= 34}>
                          <text width={12} fg={row.color ?? theme().text.base}>
                            {row.filled}<span style={{ fg: theme().text.faint }}>{row.track}</span>
                          </text>
                        </Show>
                        <text width={13} fg={row.color ?? theme().text.base}>{row.remaining}</text>
                      </box>
                      <Show when={row.reset}>
                        <text flexShrink={1} minWidth={0} fg={theme().text.muted}>{row.reset}</text>
                      </Show>
                    </box>
                  )}</For>
                </box>
                <text fg={theme().border.base}>{divider()}</text>
                <box flexDirection={inline() ? "row" : "column"} gap={inline() ? 2 : 0}>
                   <text fg={theme().text.base}><b>{view().credits}</b></text>
                   <Show when={view().expiry}>
                     <text flexShrink={1} minWidth={0} fg={theme().text.muted}>{view().expiry}</text>
                  </Show>
                </box>
              </Show>
            </box>
          </scrollbox>
          <text fg={theme().border.base}>{divider()}</text>
          <select focused options={options} height={options.length} showDescription={false}
            backgroundColor={theme().background.base} textColor={theme().text.base}
            focusedBackgroundColor={theme().background.base} focusedTextColor={theme().text.base}
            selectedBackgroundColor={theme().background.action.primary.focused}
            selectedTextColor={theme().text.action.primary.focused}
            onSelect={(_index, item) => { if (item) { resolve(item.value); dialog.clear() } }} />
          <text fg={theme().border.base}>{divider()}</text>
          <text fg={theme().text.muted}>↑↓ Select · Enter Confirm · Esc Back{overflowing() ? "\nPgUp/PgDn Scroll details" : ""}</text>
        </box>
      )
    }
    dialog.show(() => <DetailsContent />, () => resolve(undefined))
    dialog.set({ centered: true, size: "medium" })
  })
}

export default Plugin.define({
  id: "opencode-codex-toolkit.tui",
  setup(ctx) {
    const { dialog, toast } = ctx.ui
    const lifetime = new AbortController()
    const { signal } = lifetime
    const perform = accountActions(ctx, signal)
    const [accounts, setAccounts] = createSignal<QuotaAccount[]>()
    const [loadError, setLoadError] = createSignal(false)
    let busy = false

    const rpc = ctx.client.rpc(quotaRpc)
    const quotas = quotaRefresh(options =>
      rpc.status(options,
        { signal: AbortSignal.any([signal, AbortSignal.timeout(30_000)]) }) as Promise<QuotaStatus>,
    snapshot => {
      setAccounts(snapshot.accounts?.toSorted((a, b) => Number(b.active) - Number(a.active)))
      setLoadError(snapshot.error)
      runs.observed(snapshot.refreshAfterMs)
    })
    const refresh = async (force = false) => { await quotas.refresh({ force }).catch(() => {}) }
    const runs = watchQuotaRuns(ctx.data, async () => { await quotas.refreshActivity() })
    const stopUpdates = rpc.events.on("updated", event => {
      if (ctx.location && event.location.directory !== ctx.location.directory) return
      void quotas.changed()
    })
    const stopFooter = ctx.ui.slot({ append: "prompt.footer.status",
      render: () => {
        const badge = createMemo(() => footerBadge(accounts()))
        return <text fg={badge().color ?? ctx.theme.text.base}>{badge().text}</text>
      } })
    const stopSwitch = ctx.data.on("credential.switched", e => { if (e.data.integrationID === "openai") void refresh(true) })
    refresh()

    async function run() {
      if (busy || signal.aborted) return
      busy = true
      let current: string | undefined
      let filter = ""
      try {
        const refreshMenu = () => { void quotas.refreshManual() }
        void quotas.refreshMenu()
        while (!signal.aborted) {
          const choice = await pickAccount(ctx, accounts, loadError, refreshMenu, current, filter)
          if (!choice || signal.aborted) break
          filter = choice.filter
          let action: string | undefined
          let account = "accountID" in choice ? accounts()?.find(a => a.id === choice.accountID) : undefined
          if ("action" in choice) {
            action = await dialog.select({
              title: "Codex Usage actions",
              options: usageActions.map(value => ({
                title: value, value, disabled: value === "Export all" && !accounts()?.some(account => account.exportable),
              })),
            })
          } else if (account) {
            const { id, identity } = account
            current = id
            const latest = () => accounts()?.find(row => row.id === id && row.identity === identity)
            action = await details(ctx, account, latest)
            account = latest()
            if (action && (!account || !actions(account).includes(action))) continue
          }
          if (!action || signal.aborted) continue
          if (action === "Retry") {
            refreshMenu()
            continue
          }
          try {
            const outcome = await perform(action, account, accounts())
            if (outcome && !signal.aborted) {
              if (typeof outcome === "string") toast.show({ message: outcome, variant: "success" })
              else toast.show({ message: accountImportMessage(outcome), variant: "reason" in outcome ? "error" : "success" })
            }
          } catch (error) {
            if (!signal.aborted) toast.show({ variant: "error", message:
              error instanceof AccountExportError ? error.message
              : error instanceof Error && error.message === "Enter a name for the account." ? error.message
              : action === "Export account" && (error as NodeJS.ErrnoException)?.code === "EEXIST" ? "Choose a new filename; the file already exists."
              : `${action} did not complete. Check the account and try again.` })
          }
          if (!signal.aborted) void quotas.refreshMenu(true)
        }
      } catch {
        if (!signal.aborted) toast.show({ variant: "error", message: "Codex usage unavailable. Run /codex to retry." })
      } finally { busy = false }
    }
    ctx.keymap.layer(() => ({ mode: "global", commands: [{ id: "codex-toolkit.usage", title: "Codex Usage",
      group: "Codex", slash: { name: "codex" }, palette: true, run }] }))
    return () => {
      lifetime.abort()
      quotas.dispose()
      if (busy) dialog.clear()
      stopFooter(); stopSwitch(); stopUpdates(); runs.dispose()
    }
  },
})
