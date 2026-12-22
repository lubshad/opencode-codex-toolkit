import type { Plugin } from "@opencode/plugin/tui"
import type { InputRenderable, ScrollBoxRenderable } from "@opentui/core"
import { useTerminalDimensions } from "@opentui/solid"
import { createEffect, createMemo, createSignal, For, onCleanup, onMount, Show, type Accessor } from "solid-js"
import { filterAccounts, pickerQuota, summaryLines, usageSubtitle } from "./display"
import type { QuotaAccount } from "../quota/rpc"

export const usageActions = ["Add account", "Import accounts", "Export all"] as const
type PickerChoice = { accountID: string; filter: string } | { action: "Account actions"; filter: string }

const columns = { short: 5, weekly: 7, credits: 7 }

export function pickAccount(ctx: Plugin.Context, accounts: Accessor<readonly QuotaAccount[] | undefined>,
  failed: Accessor<boolean>, retry: () => void, current: string | undefined, filter: string) {
  const { dialog } = ctx.ui
  return new Promise<PickerChoice | undefined>(resolve => {
    // Mount once: the host evaluates dialog.show's render callback reactively.
    // Reading rows() to initialize the selection must not remount the input on each keystroke.
    function PickerContent() {
      const size = useTerminalDimensions()
      const theme = () => ctx.theme.surface("dialog")
      const footer = () => ctx.theme.surface("dialog.footer")
      const width = () => Math.max(1, Math.min(60, size().width - 2) - 4)
      const aligned = () => width() >= 46
      const [query, setQuery] = createSignal(filter)
      const rows = createMemo(() => filterAccounts(accounts() ?? [], query()))
      const [selectedID, setSelectedID] = createSignal(current)
      const index = createMemo(() => Math.max(0, rows().findIndex(row => row.id === selectedID())))
      const [scroll, setScroll] = createSignal<ScrollBoxRenderable>()
      const summary = createMemo(() => summaryLines(accounts(), width(), size().height))
      const subtitle = createMemo(() => usageSubtitle(accounts()))
      const height = () => {
        const reserved = (failed() && accounts() ? 11 : 10) + summary().length
          + Math.min(2, summary().length) + (subtitle() ? 2 : 0)
        return Math.min(Math.max(1, rows().length), Math.max(1, size().height - reserved))
      }
      const emptyMessage = () => {
        const saved = accounts()
        if (saved) return saved.length ? "No matching accounts" : "No saved accounts"
        return failed() ? "Codex limits unavailable" : "Loading Codex limits…"
      }
      const windowHeading = createMemo(() => {
        const headings = new Set(accounts()?.filter(row => row.state === "ready").map(row => pickerQuota(row).window))
        return headings.size === 1 ? [...headings][0] : "Short"
      })
      let search: InputRenderable | undefined

      onMount(() => {
        // Match the host's select dialog: focus after the modal has mounted and settled.
        const focus = setTimeout(() => {
          if (search && !search.isDestroyed) search.focus()
        }, 1)
        onCleanup(() => clearTimeout(focus))
      })

      function updateFilter(value: string) {
        if (value === query()) return
        setQuery(value)
        setSelectedID(undefined)
        if (scroll()?.scrollTop) scroll()?.scrollTo(0)
      }
      function move(delta: number) {
        const list = rows()
        if (list.length) setSelectedID(list[(index() + delta + list.length) % list.length].id)
      }
      function choose(account = rows()[index()]) {
        if (account) finish({ accountID: account.id, filter: query() })
      }
      function finish(choice: PickerChoice) {
        resolve(choice)
        dialog.clear()
      }
      const openActions = () => finish({ action: "Account actions", filter: query() })

      createEffect(() => {
        const list = scroll()
        const row = index()
        const visible = height()
        if (!list) return
        const from = list.scrollTop
        if (row < from) list.scrollTo(row)
        else if (row >= from + visible) list.scrollTo(row - visible + 1)
      })
      ctx.keymap.layer(() => ({ mode: "modal", priority: 1, commands: [
        { bind: "up", run: () => move(-1) }, { bind: "ctrl+p", run: () => move(-1) },
        { bind: "down", run: () => move(1) }, { bind: "ctrl+n", run: () => move(1) },
        { bind: "return", run: () => choose() },
        { bind: "ctrl+u", run: () => updateFilter("") },
        { bind: "ctrl+g", run: openActions },
        { bind: "ctrl+r", run: retry },
      ] }))

      return (
        <box flexDirection="column" paddingX={2} paddingBottom={1}>
          <box flexDirection="row" justifyContent="space-between" gap={1}>
            <text flexGrow={1} minWidth={0} wrapMode="none" truncate fg={theme().text.base}><b>Codex Usage</b></text>
            <text flexShrink={0} fg={theme().text.base} onMouseUp={openActions}>⋯ Actions</text>
          </box>
          <For each={summary()}>{(line, i) =>
            <text marginTop={i() < 2 ? 1 : 0} fg={theme().text.base} wrapMode="none" truncate>
              <For each={line}>{part => <span style={{ fg: part.muted ? theme().text.muted : part.color ?? theme().text.base }}>{part.text}</span>}</For>
            </text>
          }</For>
          <Show when={subtitle()}>{text =>
            <text marginBottom={1} fg={theme().text.muted} wrapMode="none" truncate>{text()}</text>
          }</Show>
          <input ref={el => { search = el }} value={query()} placeholder="Search accounts…"
            textColor={theme().text.base} focusedTextColor={theme().text.base}
            backgroundColor={theme().background.formfield.base} focusedBackgroundColor={theme().background.formfield.focused}
            cursorColor={theme().text.base} cursorStyle={{ style: "line", blinking: true }}
            placeholderColor={theme().text.muted} onInput={updateFilter} onSubmit={() => choose()} />
          <Show when={aligned() && rows().length > 0}>
            <box flexDirection="row" gap={1} paddingLeft={2} paddingRight={1}>
              <text flexGrow={1} flexBasis={0} fg={theme().text.muted}>Account</text>
              <text width={6} />
              <text width={columns.short} fg={theme().text.muted}>{windowHeading().padStart(columns.short)}</text>
              <text width={columns.weekly} fg={theme().text.muted}> Weekly</text>
              <text width={columns.credits} fg={theme().text.muted}>Credits</text>
            </box>
          </Show>
          <scrollbox ref={setScroll} height={height()} scrollbarOptions={{ visible: false }}>
            <box width="100%" flexDirection="column" flexShrink={0}>
              <Show when={rows().length} fallback={
                <text truncate wrapMode="none" fg={theme().text.muted}>{emptyMessage()}</text>
              }>
                <For each={rows()}>{(account, i) => {
                  const quota = pickerQuota(account)
                  const selected = () => i() === index()
                  const fg = () => selected() ? theme().text.action.primary.focused : theme().text.base
                  const muted = () => selected() ? fg() : theme().text.muted
                  const label = account.state === "ready" ? account.label + (account.stale ? " · Stale" : "")
                    : `${account.label} · ${account.state === "reconnect" ? "Reconnect" : "Unavailable"}`
                  const shortColor = () => selected() ? fg() : quota.shortColor ?? fg()
                  const weeklyColor = () => selected() ? fg() : quota.weeklyColor ?? fg()
                  return (
                    <box height={1} flexShrink={0} flexDirection="row"
                      backgroundColor={selected() ? theme().background.action.primary.focused : undefined}
                      onMouseUp={event => { if (event.button === 0 && !ctx.renderer.getSelection()?.getSelectedText()) choose(account) }}>
                      <text width={2} flexShrink={0} fg={fg()}>{selected() ? "▶" : " "}</text>
                      <box minWidth={0} flexGrow={1} flexDirection="row" gap={1} paddingRight={1}>
                        <text flexGrow={1} flexBasis={0} minWidth={0} wrapMode="none" truncate fg={fg()}>{label}</text>
                        <Show when={aligned()} fallback={
                          <>
                            <Show when={account.active}><text flexShrink={0} fg={muted()}>Active</text></Show>
                            <Show when={width() >= 36}><text flexShrink={0} fg={muted()}>
                              <span style={{ fg: shortColor() }}>{quota.window} {quota.short}</span>
                              {" · "}<span style={{ fg: weeklyColor() }}>W {quota.weekly}</span>
                              {` · ${quota.credits} cr`}
                            </text></Show>
                          </>
                        }>
                          <text width={6} flexShrink={0} fg={muted()}>{account.active ? "Active" : ""}</text>
                          <text width={columns.short} flexShrink={0} fg={shortColor()}>{quota.short.padStart(columns.short)}</text>
                          <text width={columns.weekly} flexShrink={0} fg={weeklyColor()}>{quota.weekly.padStart(columns.weekly)}</text>
                          <text width={columns.credits} flexShrink={0} fg={fg()}>{quota.credits.padStart(columns.credits)}</text>
                        </Show>
                      </box>
                    </box>
                  )
                }}</For>
              </Show>
            </box>
          </scrollbox>
          <Show when={failed() && accounts()}>
            <text truncate wrapMode="none" fg={theme().text.muted}>Could not refresh. Showing last checked values.</text>
          </Show>
          <box flexDirection="row" flexWrap="wrap" columnGap={2} backgroundColor={footer().background.base}>
            <text fg={footer().text.muted}>Enter Details</text>
            <text fg={footer().text.base} onMouseUp={openActions}>Ctrl+G Actions</text>
            <text fg={footer().text.base} onMouseUp={retry}>Ctrl+R {failed() ? "Retry" : "Refresh"}</text>
          </box>
        </box>
      )
    }
    dialog.show(() => <PickerContent />, () => resolve(undefined))
    dialog.set({ centered: true, size: "medium" })
  })
}
