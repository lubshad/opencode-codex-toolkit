import { Plugin } from "@opencode/plugin/tui"
import { createSignal } from "solid-js"
import { useTerminalDimensions } from "@opentui/solid"
import type { ScrollBoxRenderable } from "@opentui/core"
import { quotaRpc, type QuotaAccount, type QuotaStatus } from "./quota-rpc"
import { actions, badge, meter, summary, windows } from "./tui-display"
import { accountActions } from "./tui-actions"
import { watchQuotaRuns } from "./quota-run-refresh"
import { inactiveImportRequired } from "./export-errors"

function details(ctx: Plugin.Context, account: QuotaAccount) {
  const { dialog } = ctx.ui
  const { short, weekly, name } = windows(account)
  const options = actions(account).map(value => ({ name: value, value, description: "" }))
  const lines = [account.summary ?? account.description,
    ...(account.observed ? [`Last checked ${new Date(account.observed).toLocaleString()}`] : []),
    ...(account.state === "ready" ? ["", meter(name, short), meter("Weekly", weekly), "",
      `Reset credits: ${account.resetCredits ?? "unavailable"}`,
      ...(account.creditExpiry ? [`Next expires ${new Date(account.creditExpiry).toLocaleString()}`] : [])] : [])]
  return new Promise<string | undefined>(resolve => {
    dialog.show(() => {
      const size = useTerminalDimensions()
      let scroll: ScrollBoxRenderable | undefined
      const height = () => Math.max(2, Math.min(lines.join("\n").split("\n").length + 2,
        size().height - options.length - 9))
      ctx.keymap.layer(() => ({ mode: "global", commands: [
        { bind: "pageup", run: () => scroll?.scrollBy(-height()) },
        { bind: "pagedown", run: () => scroll?.scrollBy(height()) },
      ] }))
      return (
      <box flexDirection="column" paddingX={2} paddingY={1} gap={1}>
        <text fg={ctx.theme.text.base}><b>{account.label} · Account actions{account.active ? " · Active" : ""}</b></text>
        <scrollbox ref={el => { scroll = el }} height={height()}><text fg={ctx.theme.text.base}>{lines.join("\n")}</text></scrollbox>
        <select focused options={options} height={options.length} showDescription={false}
          textColor={ctx.theme.text.base} selectedTextColor={ctx.theme.text.base}
          onSelect={(_index, item) => { if (item) { resolve(item.value); dialog.clear() } }} />
        <text fg={ctx.theme.text.base}>↑↓ select · Enter · PgUp/Dn details · Esc back</text>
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
