import type { Plugin } from "@opencode/plugin/tui"
import type { InputRenderable, ScrollBoxRenderable } from "@opentui/core"
import { useTerminalDimensions } from "@opentui/solid"
import { createEffect, createMemo, createSignal, For, onCleanup, onMount, Show } from "solid-js"
import { filterAccounts, pickerQuota } from "./tui-display"
import type { QuotaAccount } from "./quota-rpc"

type PickerChoice = { accountID: string; filter: string } | { action: "Add account" | "Import account"; filter: string }

const columns = { short: 5, weekly: 7, credits: 7 }
const actions = [["ctrl+a", "Add account"], ["ctrl+o", "Import account"]] as const

export function pickAccount(ctx: Plugin.Context, accounts: readonly QuotaAccount[], current: string | undefined, filter: string) {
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
      const rows = createMemo(() => filterAccounts(accounts, query()))
      const [index, setIndex] = createSignal(Math.max(0, rows().findIndex(row => row.id === current)))
      const [scroll, setScroll] = createSignal<ScrollBoxRenderable>()
      const height = () => Math.min(Math.max(1, rows().length), Math.max(1, size().height - 10))
      const shortHeading = new Set(accounts.filter(row => row.state === "ready").map(row => pickerQuota(row).window))
      const windowHeading = shortHeading.size === 1 ? [...shortHeading][0] : "Short"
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
        setIndex(0)
        if (scroll()?.scrollTop) scroll()?.scrollTo(0)
      }
      function move(delta: number) {
        const count = rows().length
        if (count) setIndex(i => (i + delta + count) % count)
      }
      function choose(account = rows()[index()]) {
        if (account) finish({ accountID: account.id, filter: query() })
      }
      function finish(choice: PickerChoice) {
        resolve(choice)
        dialog.clear()
      }
      const runAction = (action: (typeof actions)[number][1]) => finish({ action, filter: query() })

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
        ...actions.map(([bind, action]) => ({ bind, run: () => runAction(action) })),
      ] }))

      return (
        <box flexDirection="column" paddingX={2} paddingBottom={1}>
          <box flexDirection="row" justifyContent="space-between">
            <text fg={theme().text.base}><b>Codex Usage</b></text>
            <text fg={theme().text.muted} onMouseUp={() => dialog.clear()}>Esc</text>
          </box>
          <input ref={el => { search = el }} value={query()} placeholder="Search accounts…"
            textColor={theme().text.base} focusedTextColor={theme().text.base}
            backgroundColor={theme().background.formfield.base} focusedBackgroundColor={theme().background.formfield.focused}
            cursorColor={theme().text.base} cursorStyle={{ style: "line", blinking: true }}
            placeholderColor={theme().text.muted} onInput={updateFilter} onSubmit={() => choose()} />
          <Show when={aligned() && rows().length > 0}>
            <box flexDirection="row" gap={1} paddingLeft={2} paddingRight={1}>
              <text flexGrow={1} flexBasis={0} fg={theme().text.muted}>Account</text>
              <text width={6} />
              <text width={columns.short} fg={theme().text.muted}>{windowHeading.padStart(columns.short)}</text>
              <text width={columns.weekly} fg={theme().text.muted}> Weekly</text>
              <text width={columns.credits} fg={theme().text.muted}>Credits</text>
            </box>
          </Show>
          <scrollbox ref={setScroll} height={height()} scrollbarOptions={{ visible: false }}>
            <box width="100%" flexDirection="column" flexShrink={0}>
              <Show when={rows().length} fallback={
                <text truncate wrapMode="none" fg={theme().text.muted}>{accounts.length ? "No matching accounts" : "No saved accounts"}</text>
              }>
                <For each={rows()}>{(account, i) => {
                  const quota = pickerQuota(account)
                  const selected = () => i() === index()
                  const fg = () => selected() ? theme().text.action.primary.focused : theme().text.base
                  const muted = () => selected() ? fg() : theme().text.muted
                  const label = account.state === "ready" ? account.label
                    : `${account.label} · ${account.state === "reconnect" ? "Reconnect" : "Unavailable"}`
                  const inline = `${quota.window} ${quota.short} · W ${quota.weekly} · ${quota.credits} cr`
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
                            <Show when={width() >= 36}><text flexShrink={0} fg={muted()}>{inline}</text></Show>
                          </>
                        }>
                          <text width={6} flexShrink={0} fg={muted()}>{account.active ? "Active" : ""}</text>
                          <text width={columns.short} flexShrink={0} fg={fg()}>{quota.short.padStart(columns.short)}</text>
                          <text width={columns.weekly} flexShrink={0} fg={fg()}>{quota.weekly.padStart(columns.weekly)}</text>
                          <text width={columns.credits} flexShrink={0} fg={fg()}>{quota.credits.padStart(columns.credits)}</text>
                        </Show>
                      </box>
                    </box>
                  )
                }}</For>
              </Show>
            </box>
          </scrollbox>
          <box flexDirection="row" flexWrap="wrap" columnGap={2} backgroundColor={footer().background.base}>
            <text fg={footer().text.muted}>Enter Details</text>
            <text fg={footer().text.base} onMouseUp={() => runAction("Add account")}>Ctrl+A {width() >= 56 ? "Add account" : "Add"}</text>
            <text fg={footer().text.base} onMouseUp={() => runAction("Import account")}>Ctrl+O {width() >= 56 ? "Import account" : "Import"}</text>
          </box>
        </box>
      )
    }
    dialog.show(() => <PickerContent />, () => resolve(undefined))
    dialog.set({ centered: true, size: "medium" })
  })
}
