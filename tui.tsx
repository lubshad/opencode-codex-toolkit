import { Plugin } from "@opencode/plugin/tui"
import { createSignal, For, Show } from "solid-js"
import { useTerminalDimensions } from "@opentui/solid"
import type { ScrollBoxRenderable } from "@opentui/core"
import { quotaRpc, type QuotaAccount, type QuotaStatus } from "./quota-rpc"
import { accountDetails, actions, badge, summary } from "./tui-display"
import { accountActions } from "./tui-actions"
import { watchQuotaRuns } from "./quota-run-refresh"
import { inactiveImportRequired } from "./export-errors"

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
    let revision = 0
    let busy = false

    async function load(all: boolean, requestSignal = signal) {
      const seq = ++revision
      const { accounts, refreshAfterMs } = await ctx.client.rpc(quotaRpc).status({
        activeOnly: !all, includeCreditExpiry: all,
      }, { signal: requestSignal }) as QuotaStatus
      requestSignal.throwIfAborted()
      if (seq === revision) {
        setActive(accounts.find(a => a.active))
        runs.observed(refreshAfterMs)
      }
      return accounts.sort((a, b) => Number(b.active) - Number(a.active))
    }
    const refresh = async () => { await load(false).catch(() => {}) }
    const runs = watchQuotaRuns(ctx.data, refresh)
    const stopFooter = ctx.ui.slot({ append: "prompt.footer.status",
      render: () => <text fg={ctx.theme.text.base}>{badge(active())}</text> })
    const stopSwitch = ctx.data.on("credential.switched", e => { if (e.data.integrationID === "openai") refresh() })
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
          accounts = await load(true, AbortSignal.any([signal, loading.signal]))
        } catch (error) {
          if (loading.signal.aborted) return
          throw error
        } finally {
          if (!loading.signal.aborted) dialog.clear()
        }
        while (!signal.aborted) {
          let globalAction: string | undefined
          const previous = filter
          // Select has no initial-query prop. Retain the last filter as an explicit,
          // clearable scope on back; typing a new query replaces that scope.
          const choice = await dialog.select({
            title: "Codex Usage", current,
            placeholder: previous ? `Filtered: ${previous} · type to replace` : accounts.length ? "Filter accounts…" : "No saved accounts",
            options: accounts.map(a => ({ title: `${a.label}${a.active ? " · Active" : ""}`, value: a.id, description: summary(a) })),
            search(query, rows) {
              filter = query || previous
              return rows.filter(r => r.title.toLowerCase().includes(filter.toLowerCase()))
            },
            actions: [
              ["ctrl+a", "Add account"], ["ctrl+o", "Import account"], ...(previous ? [["ctrl+u", "Clear filter"]] : []),
            ].map(([bind, title]) => ({ bind, title, selection: "none" as const,
              onTrigger() { globalAction = title; dialog.clear() } })),
          })
          if (signal.aborted) break
          if (globalAction === "Clear filter") { filter = ""; continue }
          if (!globalAction && choice === undefined) break
          let action = globalAction
          const account = accounts.find(a => a.id === choice)
          if (!action && account) {
            current = account.id
            action = await details(ctx, account)
          }
          if (!action || signal.aborted) continue
          try {
            const message = await perform(action, account)
            if (message && !signal.aborted) toast.show({ message, variant: "success" })
          } catch (error) {
            if (!signal.aborted) toast.show({ variant: "error", message:
              error instanceof Error && [inactiveImportRequired, "Account transfer requires HTTPS or a local connection."].includes(error.message) ? error.message
              : action === "Export account" && (error as NodeJS.ErrnoException)?.code === "EEXIST" ? "Choose a new filename; the file already exists."
              : `${action} did not complete. Check the account and try again.` })
          }
          accounts = await load(true)
        }
      } catch {
        if (!signal.aborted) toast.show({ variant: "error", message: "Codex usage unavailable. Run /codex to retry." })
      } finally { busy = false }
    }
    ctx.keymap.layer(() => ({ mode: "global", commands: [{ id: "codex-toolkit.usage", title: "Codex Usage",
      group: "Codex", slash: { name: "codex" }, palette: true, run }] }))
    return () => {
      lifetime.abort()
      if (busy) dialog.clear()
      stopFooter(); stopSwitch(); runs.dispose()
    }
  },
})
