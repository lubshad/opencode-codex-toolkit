import { Plugin } from "@opencode/plugin/tui"
import { createSignal, For, Show } from "solid-js"
import { useTerminalDimensions } from "@opentui/solid"
import type { ScrollBoxRenderable } from "@opentui/core"
import { quotaRpc, type QuotaAccount, type QuotaStatus } from "./quota-rpc"
import { accountDetails, actions, badge } from "./tui-display"
import { accountActions } from "./tui-actions"
import { pickAccount, usageActions } from "./tui-picker"
import { watchQuotaRuns } from "./quota-run-refresh"
import { quotaRefresh } from "./rune/quota-refresh.js"
import { AccountExportError } from "./export-errors"
import { accountImportMessage } from "./account-workflows"

const detailsWidth = 60 // OpenCode's medium dialog.
const detailsPadding = 2

function details(ctx: Plugin.Context, account: QuotaAccount) {
  const { dialog } = ctx.ui
  const view = accountDetails(account)
  const options = actions(account).map(value => ({ name: value, value, description: "" }))
  return new Promise<string | undefined>(resolve => {
    dialog.show(() => {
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
                  <text flexGrow={1} flexShrink={1} minWidth={0} wrapMode="char" fg={theme().text.base}><b>{view.title}</b></text>
                  <Show when={view.checked}>
                    <text fg={theme().text.muted}>{view.checked}</text>
                  </Show>
                </box>
                <Show when={view.subtitle}>
                  <text wrapMode="char" fg={theme().text.muted}>{view.subtitle}</text>
                </Show>
              </box>
              <Show when={view.quota.length}>
                <box marginTop={1} flexDirection="column">
                  <For each={view.quota}>{row => (
                    <box flexDirection={inline() ? "row" : "column"} gap={inline() ? 1 : 0}>
                      <box flexDirection="row" gap={1}>
                        <text width={7} fg={theme().text.base}><b>{row.name}</b></text>
                        <Show when={width() >= 34}>
                          <text width={12} fg={theme().text.base}>
                            {row.filled}<span style={{ fg: theme().text.faint }}>{row.track}</span>
                          </text>
                        </Show>
                        <text width={13} fg={theme().text.base}>{row.remaining}</text>
                      </box>
                      <Show when={row.reset}>
                        <text flexShrink={1} minWidth={0} fg={theme().text.muted}>{row.reset}</text>
                      </Show>
                    </box>
                  )}</For>
                </box>
                <text fg={theme().border.base}>{divider()}</text>
                <box flexDirection={inline() ? "row" : "column"} gap={inline() ? 2 : 0}>
                  <text fg={theme().text.base}><b>{view.credits}</b></text>
                  <Show when={view.expiry}>
                    <text flexShrink={1} minWidth={0} fg={theme().text.muted}>{view.expiry}</text>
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
    }, () => resolve(undefined))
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
    const [active, setActive] = createSignal<QuotaAccount>()
    let busy = false

    const quotas = quotaRefresh(({ activeOnly, includeCreditExpiry, signal: requestSignal }) =>
      ctx.client.rpc(quotaRpc).status({ activeOnly, includeCreditExpiry }, { signal: requestSignal ?? signal }) as Promise<QuotaStatus>,
    snapshot => {
      setActive(snapshot.active)
      runs.observed(snapshot.refreshAfterMs)
    })
    async function load(requestSignal = signal) {
      const snapshot = await quotas.refresh({ includeCreditExpiry: true, signal: requestSignal })
      if (snapshot.error || !snapshot.accounts) throw new Error("Codex usage unavailable")
      return [...snapshot.accounts].sort((a, b) => Number(b.active) - Number(a.active))
    }
    const refresh = async (force = false) => { await quotas.refreshBadge(force).catch(() => {}) }
    const runs = watchQuotaRuns(ctx.data, () => refresh())
    const stopFooter = ctx.ui.slot({ append: "prompt.footer.status",
      render: () => <text fg={ctx.theme.text.base}>{badge(active())}</text> })
    const stopSwitch = ctx.data.on("credential.switched", e => { if (e.data.integrationID === "openai") void refresh(true) })
    refresh()

    async function run() {
      if (busy || signal.aborted) return
      busy = true
      let current: string | undefined
      let filter = ""
      try {
        const loading = new AbortController()
        dialog.show(() => <box padding={1}><text fg={ctx.theme.text.base}>Loading Codex usage…  Esc cancel</text></box>,
          () => loading.abort())
        let accounts: QuotaAccount[]
        try {
          accounts = await load(AbortSignal.any([signal, loading.signal]))
        } catch (error) {
          if (loading.signal.aborted) return
          throw error
        } finally {
          if (!loading.signal.aborted) dialog.clear()
        }
        while (!signal.aborted) {
          const choice = await pickAccount(ctx, accounts, current, filter)
          if (!choice || signal.aborted) break
          filter = choice.filter
          let action: string | undefined
          const account = "accountID" in choice ? accounts.find(a => a.id === choice.accountID) : undefined
          if ("action" in choice) {
            action = await dialog.select({
              title: "Codex Usage actions",
              options: usageActions.map(value => ({
                title: value, value, disabled: value === "Export all" && !accounts.some(account => account.exportable),
              })),
            })
          } else if (account) {
            current = account.id
            action = await details(ctx, account)
          }
          if (!action || signal.aborted) continue
          try {
            const outcome = await perform(action, account, accounts)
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
          accounts = await load()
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
      stopFooter(); stopSwitch(); runs.dispose()
    }
  },
})
