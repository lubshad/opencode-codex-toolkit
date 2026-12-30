import { matchSignIn, reconnectPlan } from "../quota/status"
import type { QuotaAccount, ReconnectRequest } from "../quota/rpc"
import { expect, test } from "bun:test"
import { readFileSync } from "node:fs"
import { runInNewContext } from "node:vm"
import { createRequire } from "node:module"

const source = readFileSync(new URL("../../rune/init.js", import.meta.url), "utf8")
// Installed companions only get declared capabilities. --plugin-dir grants all of them.
const nativeEntry = createRequire(import.meta.url).resolve("opencode-codex-toolkit/gui-experimental")
const manifest = Bun.TOML.parse(readFileSync(nativeEntry, "utf8"))
test("OpenCode Dev resolves the packaged native companion", () => {
  expect(nativeEntry).toBe(requireRune.resolve("./plugin.toml"))
  expect(manifest.id).toBe("opencode-codex-toolkit")
})
function requireCapability(name: string) {
  if (!manifest.capabilities?.includes(name)) throw Error("Missing plugin capability: " + name)
}
const requireRune = createRequire(new URL("../../rune/init.js", import.meta.url))
const account = (label: string, active: boolean) => ({
  id: label, identity: `${label}-workspace`, label, active, state: "ready", resetCredits: 1,
  windows: [{ minutes: 300, remaining: 72, reset: null }],
})
type Call = [string, string, Record<string, unknown>, { server: string; directory: string }]
const ok = (output: unknown) => ({ ok: true, json: { output } })
type Node = {
  color?: string; fill?: string; image?: string
  onPointerMove?: (event: { nx: number; ny: number; inside: boolean }) => void
  onHover?: (event: { entered: boolean }) => void
  key?: string; text?: string; label?: string; pin?: object; checked?: boolean; disabled?: boolean
  onPress?: () => Promise<void>; onChange?: (event: { checked?: boolean; value?: string }) => void; children?: Node[]
}

function mount(reply: (...call: Call) => unknown, request = async (...args: any[]): Promise<any> => ({ ok: false }),
  runFile?: (input: { action: string; stdin: string }) => { ok: boolean; stdout: string }) {
  const images: string[] = [], released: string[] = []
  const calls: Call[] = []
  const jobs: Promise<unknown>[] = []
  const events = new Map<string, (...args: any[]) => any>()
  const timers = new Set<() => Promise<void>>()
  const signal = (key: string) => ({ Connect(fn: (...args: any[]) => unknown) { events.set(key, fn) } })
  let session = { id: "session-a", serverId: "server-a", directory: "/a" }
  let narrow = false
  let popover: { id: string; anchorKey: string; side: string; align: string } | undefined
  let confirm = async () => false
  let prompt = async (_options: { initial: string }): Promise<string | null> => null
  let slot: { at: string; order: number; render(view: unknown, props: unknown): Node }
  let command: { slash: { name: string }; run(): Promise<void> }
  let analytics: { render(view: unknown, props: unknown): Node }
  let opened: string | undefined
  let panel: { render(view: unknown): Node }
  const view = { Memo: (_key: string, _version: string, build: () => Node) => build() }
  const container = (props: Node, children: Node[]) => ({ ...props, children })
  const module = { exports: (_ctx: unknown) => {} }
  const task = {
    spawn(fn: () => Promise<unknown>) { jobs.push(fn()) },
    defer(fn: () => void) { fn() },
    delay(_seconds: number, fn: () => Promise<void>) { timers.add(fn); return fn },
    cancel(fn: () => Promise<void>) { timers.delete(fn) },
  }
  const ui = {
    surface: (props: Node) => props,
    select: (props: Node) => props, image: (props: Node) => props, icon: () => ({}), iconButton: (props: Node) => props, button: (props: Node) => props, field: (props: Node) => props,
    checkbox: (props: Node) => props,
    text: (text: string, props: Node) => ({ ...props, text }), col: container, row: container, box: container, divider: () => ({}),
  }
  function load(name: string): unknown {
    if (name === "@opencode/plugin") return { defineWindow: (setup: unknown) => setup }
    if (name === "@opencode/ui") return ui
    if (name !== "./accounts" && name !== "./analytics") return requireRune(name)
    const module = { exports: {} }
    runInNewContext(readFileSync(new URL(`../../rune/${name.slice(2)}.js`, import.meta.url), "utf8"), { module, require: load, task })
    return module.exports
  }
  // Match Rune's non-callable Symbol object.
  runInNewContext(source, { module, require: load, task, Symbol: {
    asyncIterator: Symbol.asyncIterator, iterator: Symbol.iterator,
    toPrimitive: Symbol.toPrimitive, toStringTag: Symbol.toStringTag,
  } })
  let dialogID: string | undefined
  type DialogSpec = { id: string; render(view: unknown): Node; onDismiss(): void }
  const dialogs = new Map<string, DialogSpec>()
  const urls: string[] = []
  const errors: string[] = []
  const notices: string[] = []
  let text = ""
  module.exports({
    services: {
      Store: { Value: (_name: string, value: string) => ({ Get: () => value, Set: (v: string) => { value = v }, Version: () => 0 }) },
      Images: { FromSvg: (svg: string) => `chart-${images.push(svg)}`, Release(id: string) { released.push(id) } },
      Theme: { Current: () => ({ scheme: "dark" }), Changed: signal("theme") },
      App: { Platform: "macos" },
      get Process() {
        requireCapability("process")
        return this.processMock
      },
      processMock: {
        RunAsync: ({ args }: { args: string[] }) => runFile!({ action: args.at(-2)!, stdin: "" }),
        Spawn({ args }: { args: string[] }) {
          const action = args.at(-2)!
          const exit = Promise.withResolvers<{ code: number }>()
          let output: (stream: string, line: string) => void = () => {}
          let bundle = ""
          let closed = false
          return {
            Output: { Connect(receive: typeof output) {
              output = receive
              queueMicrotask(() => output("stdout", "ready"))
              return { Disconnect() {} }
            } },
            WaitAsync: () => exit.promise,
            Write(text: string, close: boolean) {
              if (closed) return false
              closed = close
              if (!close) {
                bundle = JSON.parse(text)
                queueMicrotask(() => output("stdout", "prepared"))
              } else if (text === "commit\n") {
                const result = runFile!({ action, stdin: bundle })
                exit.resolve({ code: result.ok ? 0 : 1 })
              } else exit.resolve({ code: 1 })
              return true
            },
          }
        },
      },
      Servers: { Endpoint: () => ({ sameMachine: true, url: "http://localhost:4096" }) },
      Sessions: { Routed: () => session, RoutedChanged: signal("route") },
      Server: {
        IsLive: () => true, CanWrite: () => true, Connected: signal("connected"), OnEvent: signal,
        RequestAsync: request, EncodeUri: encodeURIComponent,
        RpcAsync: async (...call: Call) => {
          requireCapability("server-write")
          calls.push(call)
          return reply(...call)
        },
      },
      Popover: {
        IsOpen: (id: string) => popover?.id === id,
        Open: (spec: typeof popover) => { popover = spec },
        Close: () => { popover = undefined },
      },
      Layout: { Narrow: () => narrow, OpenPanel(id: string) { opened = id } },
      Dialog: {
        AnyOpen: () => !!dialogID, IsOpen: (id: string) => dialogID === id,
        Open: (id: string) => { dialogID = id }, Close: () => { dialogID = undefined },
        ConfirmAsync: () => confirm(),
        PromptAsync: (options: { initial: string }) => prompt(options),
      },
      System: { OpenExternal: (url: string) => urls.push(url), RandomId: () => crypto.randomUUID(), Now: () => 1_000 },
      Toast: { Info(message: string) { notices.push(message) }, Success(message: string) { notices.push(message) },
        Error(message: string) { errors.push(message) } },
      I18n: { Locale: () => ({ id: "en" }), Date: (value: number, format: string) => `${format}:${value}` },
    },
    CreateSignal: () => ({ Fire() {}, Version: () => 1 }),
    CreateEditor: () => ({ Focus() {}, Text: () => text, SetText: (value: string) => { text = value }, Version: () => 1 }),
    AddDialog(spec: DialogSpec) { dialogs.set(spec.id, spec) },
    AddSlot: (spec: typeof slot) => { slot = spec },
    AddPanel(spec: typeof analytics) { analytics = spec },
    AddPopover: (spec: typeof panel) => { panel = spec },
    AddCommand: (spec: typeof command) => { command = spec },
    Disposing: signal("dispose"),
  })
  function flatten(node: Node): Node[] { return [node, ...(node.children ?? []).flatMap(flatten)] }
  function badge(compact = false) { return slot.render(view, { sessionId: session.id, active: true, compact }).children![0] }
  return {
    calls, jobs, timers, urls, errors, notices, images, released,
    input(value: string) { text = value },
    dialog: () => dialogID ? flatten(dialogs.get(dialogID)!.render(view)) : undefined,
    dismiss() {
      const dialog = dialogID && dialogs.get(dialogID)
      dialogID = undefined
      if (dialog) dialog.onDismiss()
    },
    emit: (name: string, data?: unknown) => events.get(name)!(data),
    route(next: typeof session, beforeEvent?: () => void) { session = next; beforeEvent?.(); events.get("route")!() },
    confirm(fn: () => Promise<boolean>) { confirm = fn },
    prompt(fn: typeof prompt) { prompt = fn },
    badge, slot: () => slot, popover: () => popover,
    setNarrow() { narrow = true },
    trigger: () => { expect(command.slash.name).toBe("codex"); return command.run() },
    nodes: () => flatten(panel.render(view)),
    analytics(width = 600) {
      expect(opened).toBe("analytics")
      return flatten(analytics.render(view, { sessionId: session.id, width }))
    },
  }
}

test("expanding the popover opens analytics and month changes use the loaded snapshot", async () => {
  const app = mount((_, method) => method === "history" ? ok({
    today: "2026-12-15", refreshAfterMs: 50000, accounts: [
      { id: "a", label: "Studio", days: [{ date: "2026-11-30", tokens: 1234 }, { date: "2026-12-12", tokens: 9876 }] },
    ],
  }) : ok({ accounts: [account("Studio", true)] }))
  await Promise.all(app.jobs)
  await app.trigger()
  expect(app.calls.some(call => call[1] === "history")).toBe(false)
  await app.nodes().find(node => node.key === "codex-expand")!.onPress!()
  expect(app.popover()).toBeUndefined()
  expect(app.analytics().some(node => node.text === "December 2026")).toBe(true)
  expect(app.analytics().some(node => node.text === "$0.03")).toBe(true)
  const picker = app.analytics().find(node => node.label === "Pricing model")!
  picker.onChange!({ value: "GPT-6.2 Sol" })
  expect(app.analytics().some(node => node.text === "$0.01")).toBe(true)
  await app.analytics().find(node => node.label === "Previous month")!.onPress!()
  expect(app.analytics().some(node => node.text === "0.001M")).toBe(true)
  expect(app.calls.filter(call => call[1] === "history")).toHaveLength(1)
})

test("analytics ranks accounts by selected month, with missing reports below zero usage", async () => {
  const accounts = [
    { id: "a", label: "Empty", days: [] },
    { id: "b", label: "Work", days: [{ date: "2026-12-01", tokens: 5 }, { date: "2026-11-01", tokens: 8 }] },
    { id: "c", label: "Studio", days: [{ date: "2026-12-01", tokens: 3 }, { date: "2026-12-02", tokens: 3 }] },
    { id: "d", label: "Idle", days: [{ date: "2026-12-01", tokens: 0 }] },
  ]
  const app = mount((_, method) => method === "history"
    ? ok({ today: "2026-12-15", accounts })
    : ok({ accounts: [account("Work", true)] }))
  await Promise.all(app.jobs)
  await app.trigger()
  await app.nodes().find(node => node.key === "codex-expand")!.onPress!()
  const labels = () => app.analytics().map(node => node.text).filter(text => accounts.some(a => a.label === text))
  expect(labels()).toEqual(["Studio", "Work", "Idle", "Empty"])
  await app.analytics().find(node => node.label === "Previous month")!.onPress!()
  expect(labels()).toEqual(["Work", "Empty", "Studio", "Idle"])
  expect(app.calls.filter(call => call[1] === "history")).toHaveLength(1)
})

test("donut hover follows the drawn arcs and clears in the hole, gaps and on exit", async () => {
  const app = mount((_, method) => method === "history" ? ok({
    today: "2026-12-15", refreshAfterMs: 50000, accounts: [
      { id: "a", label: "Work", days: [{ date: "2026-12-12", tokens: 1000000 }] },
      { id: "b", label: "Empty", days: [] },
      { id: "c", label: "Studio", days: [{ date: "2026-12-12", tokens: 3000000 }] },
    ],
  }) : ok({ accounts: [account("Work", true)] }))
  await Promise.all(app.jobs)
  await app.trigger()
  await app.nodes().find(node => node.key === "codex-expand")!.onPress!()
  for (const width of [360, 1200]) {
    const nodes = () => app.analytics(width)
    const move = (nx: number, ny: number) => nodes().find(n => n.onPointerMove)!.onPointerMove!({ nx, ny, inside: true })
    const detail = () => nodes().find(n => n.text?.includes("of total ·"))?.text
    move(0.8, 0.2)
    expect(detail()).toBe("Work · 1.0M tokens · 25.0% of total · $3.52 estimated")
    move(0.07, 0.5)
    expect(detail()).toBe("Studio · 3.0M tokens · 75.0% of total · $10.56 estimated")
    move(0.5, 0.5)
    expect(detail()).toBeUndefined()
    move(0.8, 0.2)
    move(0.93, 0.5)
    expect(detail()).toBeUndefined()
    move(0.8, 0.2)
    nodes().find(n => n.key === "usage-donut")!.onHover!({ entered: false })
    expect(detail()).toBeUndefined()
  }
  expect(app.calls.filter(call => call[1] === "history")).toHaveLength(1)
})

test("Codex Usage header exports only checked accounts in one backup", async () => {
  const rows = [
    { ...account("Work", true), exportable: true },
    { ...account("Old", false), state: "reconnect", exportable: true },
    { ...account("Unreadable", false), exportable: false },
    account("Unknown eligibility", false),
  ]
  const files: [string, string][] = []
  const bundle = '[{"id":"Old"}]'
  let rejected = false
  const rune = mount((_id, method) => method === "exportAccounts"
    ? rejected ? { ok: false, json: { type: "export_failed", data: { reason: "size" } } } : ok({ bundle })
    : ok({ accounts: rows }),
    undefined, ({ action, stdin }) => {
      files.push([action, stdin])
      return { ok: true, stdout: action === "pick" ? "/backup.json" : "" }
    })
  await rune.trigger()
  expect(rune.nodes().some(node => node.text === "Add account")).toBe(false)
  await rune.nodes().find(node => node.label === "Codex Usage actions")!.onPress!()
  for (const action of ["Add account", "Import accounts", "Export all"]) {
    expect(rune.nodes().some(node => node.label === action)).toBe(true)
  }
  await rune.nodes().find(node => node.label === "Export all")!.onPress!()
  const checkbox = (text: string) => rune.dialog()!.find(node => node.text === text)
  expect(checkbox("Work")?.checked).toBe(true)
  expect(checkbox("Old")?.checked).toBe(true)
  expect(checkbox("Unreadable")).toBeUndefined()
  expect(checkbox("Unknown eligibility")).toBeUndefined()
  checkbox("Work")!.onChange!({ checked: false })
  checkbox("Old")!.onChange!({ checked: false })
  expect(checkbox("Export")?.disabled).toBe(true)
  checkbox("Old")!.onChange!({ checked: true })
  await checkbox("Export")!.onPress!()
  expect(rune.dialog()).toBeUndefined()
  expect(rune.calls.filter(([, method]) => method === "exportAccounts").map(call => call[2])).toEqual([{ ids: ["Old"] }])
  expect(files).toEqual([["pick", ""], ["write", bundle]])
  rejected = true
  await rune.trigger()
  await rune.nodes().find(node => node.label === "Codex Usage actions")!.onPress!()
  await rune.nodes().find(node => node.label === "Export all")!.onPress!()
  await checkbox("Export")!.onPress!()
  expect(rune.errors.at(-1)).toContain("exceed the backup size limit")
  expect(files).toEqual([["pick", ""], ["write", bundle], ["pick", ""]])
})

test("light mode recolors quota without fetching accounts again", async () => {
  const app = mount(() => ok({ accounts: ["Work", "Other"].map((name, i) => ({
    ...account(name, !i), windows: [
      { minutes: 300, remaining: i ? 30 : 0, reset: null },
      { minutes: 10080, remaining: 72, reset: null },
    ],
  })) }))
  await app.jobs[0]
  app.nodes()
  const reads = app.calls.length
  app.emit("theme", { scheme: "light" })
  const nodes = app.nodes()
  expect(app.badge().children?.[0].color).toBe("#905800")
  expect(nodes.find(node => node.text === "0% remaining")?.color).toBe("#ba2c36")
  expect(nodes.find(node => node.text === "72%")?.color).toBe("#14713d")
  expect(nodes.some(node => node.fill === "#14713d")).toBe(true)
  expect(app.images[2]).toContain('stroke="#905800"')
  expect(app.images[3]).toContain('stroke="#14713d"')
  expect(app.released).toEqual(["chart-1", "chart-2"])
  app.emit("theme", { scheme: "dark" })
  expect(app.badge().children?.[0].color).toBe("#e5ac45")
  expect(app.calls).toHaveLength(reads)
})

test("quota donuts reuse unchanged images, show empty and full rings, and release replaced graphics", async () => {
  let five = 9
  const app = mount(() => ok({ accounts: ["Work", "Other"].map((name, i) => ({
    ...account(name, !i), windows: [
      { minutes: 300, remaining: five, reset: null },
      { minutes: 10080, remaining: 100, reset: null },
    ],
  })) }))
  await app.jobs[0]
  const nodes = app.nodes()
  expect(nodes.filter(node => node.image)).toHaveLength(2)
  expect(app.images[0]).toContain('<path stroke="#ef6666"')
  expect(app.images[1]).toContain('r="45" stroke="#6bd68b"')
  expect(nodes.find(node => node.text === "9% remaining")?.color).toBe("#ef6666")
  expect(nodes.some(node => node.fill === "#ef6666")).toBe(true)
  expect(app.badge().children?.[0].color).toBe("#ef6666")
  app.nodes()
  expect(app.images).toHaveLength(2)
  five = 0
  await app.trigger()
  expect(app.nodes().find(node => node.text === "0%")?.color).toBe("#ef6666")
  expect(app.images).toHaveLength(3)
  expect(app.images[2]).not.toContain("<path")
  expect(app.released).toEqual(["chart-1"])
  await app.emit("dispose")
  expect(app.released.sort()).toEqual(["chart-1", "chart-2", "chart-3"])
})

test("Rune opens Codex Usage and switches accounts through the routed server", async () => {
  const a = account("Work", true)
  const b = account("Personal", false)
  for (const row of [a, b]) row.windows.push({ minutes: 10080, remaining: 84, reset: null })
  b.windows[0].remaining = 28
  const rune = mount((_id, method, input) => method === "status"
    ? ok({ accounts: input.activeOnly ? [a] : [a, b] })
    : ok({}))
  await rune.jobs[0]
  expect(rune.badge().children?.map(node => node.text)).toEqual(["Codex · 5h 50% · 2/2 ready", "▾"])
  expect(rune.badge(true).children?.[0].text).toBe("Codex · 5h 50%")
  expect(rune.nodes().map(node => node.text)).toEqual(expect.arrayContaining([
    "2 of 2 accounts ready", "50%", "84%", "1.0 full 5h quota remaining",
  ]))
  expect(rune.slot()).toMatchObject({ at: "session.header", order: 9 })
  await rune.badge().onPress!()
  expect(rune.popover()).toMatchObject({ anchorKey: rune.badge().key, side: "bottom", align: "end" })
  await rune.badge().onPress!()
  expect(rune.popover()).toBeUndefined()
  await rune.trigger()
  expect(rune.popover()?.anchorKey).toBe(rune.badge().key)
  expect(rune.nodes().map(node => node.text)).toContain("72% remaining")
  await rune.nodes().find(node => node.key === "codex-toolkit-account-menu-Personal")!.onPress!()
  const actions = rune.nodes()
  for (const label of ["Switch to this account", "Export account", "Rename", "Remove"]) {
    expect(actions.some(node => node.text === label)).toBe(true)
  }
  await actions.find(node => node.label === "Switch to this account")!.onPress!()
  expect(rune.calls).toContainEqual(["opencode-codex-toolkit.quota", "switchAccount", { id: "Personal" }, {
    server: "server-a", directory: "/a", timeout: 30,
  }])
  rune.setNarrow()
  await rune.trigger()
  expect(rune.popover()?.anchorKey).toBe("narrow-location")
})

test("Rune dismisses account actions on a second press or a press elsewhere in Codex Usage", async () => {
  const saved = account("Work", false)
  const rune = mount(() => ok({ accounts: [saved] }))
  await rune.jobs[0]
  await rune.trigger()
  const pressMenu = () => rune.nodes().find(node => node.key === "codex-toolkit-account-menu-Work")!.onPress!()
  const visible = () => rune.nodes().some(node => node.text === "Export account")
  await pressMenu()
  expect(visible()).toBe(true)
  const dropdown = rune.nodes().find(node => node.key === "codex-toolkit-account-dropdown-Work")
  expect(dropdown?.pin).toMatchObject({ right: 0 })
  await pressMenu()
  expect(visible()).toBe(false)
  await pressMenu()
  await rune.nodes()[0].onPress!()
  expect(visible()).toBe(false)
  expect(rune.popover()?.id).toBe("usage")
})

test("Rune renames and removes a saved sign-in that needs to reconnect", async () => {
  const saved = { ...account("Work", true), state: "reconnect" }
  let removed = false
  const writes: unknown[][] = []
  const rune = mount(() => ok({ accounts: removed ? [] : [saved] }), async (method, path, body, options) => {
    writes.push([method, path, body, options])
    if (method === "PATCH") saved.label = body.label
    if (method === "DELETE") removed = true
    return { ok: true }
  })
  await rune.jobs[0]
  const menu = async (choice: string) => {
    await rune.trigger()
    await rune.nodes().find(node => node.key === "codex-toolkit-account-menu-Work")!.onPress!()
    const options = rune.nodes()
    expect(options.some(node => node.text === "Export account" || node.text === "Switch to this account")).toBe(false)
    await options.find(node => node.label === choice)!.onPress!()
  }
  rune.prompt(async options => {
    expect(options).toMatchObject({ initial: "Work" })
    return "  Studio  "
  })
  await menu("Rename")
  expect(writes).toEqual([["PATCH", "/api/credential/Work", { label: "Studio" },
    { server: "server-a", directory: "/a", timeout: 30 }]])
  expect(rune.badge().children?.[0].text).toContain("Studio")
  await menu("Remove")
  expect(writes).toHaveLength(1)
  rune.confirm(async () => true)
  await menu("Remove")
  expect(writes[1]).toEqual(["DELETE", "/api/credential/Work", null, { server: "server-a", directory: "/a", timeout: 30 }])
  await rune.trigger()
  expect(rune.nodes().some(node => node.key === "codex-toolkit-account-menu-Work")).toBe(false)
})

test("Rune never replaces the routed badge with a late reply from another server", async () => {
  let finish!: (value: unknown) => void
  const rune = mount((_id, _method, _input, options) => options.server === "server-a"
    ? new Promise(resolve => { finish = resolve })
    : ok({ accounts: [account("New", true)] }))
  rune.route({ id: "session-a", serverId: "server-b", directory: "/b" })
  await rune.jobs[1]
  finish(ok({ accounts: [account("Old", true)] }))
  await rune.jobs[0]
  expect(rune.badge().children?.[0].text).toContain("New")
})

test("Rune renders basic limits while reset-credit expiry is still loading", async () => {
  const basic = Promise.withResolvers<unknown>()
  const details = Promise.withResolvers<unknown>()
  const detailsStarted = Promise.withResolvers<void>()
  const rune = mount((_id, _method, input) => {
    if (!input.includeCreditExpiry) return basic.promise
    detailsStarted.resolve()
    return details.promise
  })
  const opening = rune.trigger()
  expect(rune.nodes().map(node => node.text)).toContain("Loading Codex limits…")
  basic.resolve(ok({ accounts: [account("Work", true)] }))
  await detailsStarted.promise
  expect(rune.nodes().map(node => node.text)).toContain("72% remaining")
  expect(rune.calls.map(([, , input]) => input.includeCreditExpiry)).toEqual([false, true])
  details.resolve(ok({ accounts: [{ ...account("Work", true), resetCredits: 2 }] }))
  await opening
  expect(rune.nodes().map(node => node.text)).toContain("Reset credits: 2")
})

test("Rune keeps the percentage in compact tab headers", async () => {
  const rune = mount(() => ok({ accounts: [account("Work", true)] }))
  await rune.jobs[0]
  expect(rune.badge(true)?.children?.[0].text).toContain("5h 72%")
  expect(rune.badge(true)?.label).toContain("Work")
})

test("Rune renders the cached percentage before the tab change event reaches the plugin", async () => {
  const rune = mount(() => ok({ accounts: [account("Work", true)] }))
  await rune.jobs[0]
  rune.route({ id: "session-b", serverId: "server-a", directory: "/a" }, () => {
    expect(rune.badge()?.label).toContain("5h 72%")
  })
  await rune.jobs[1]
})

test("Rune keeps the Codex header reading when switching to a new workspace on the same server", async () => {
  const next = Promise.withResolvers<unknown>()
  const rune = mount((_id, _method, _input, { directory, server }) => {
    if (server !== "server-a") return ok({ accounts: [] })
    return directory === "/a" ? ok({ accounts: [account("Work", true)] }) : next.promise
  })
  await rune.jobs[0]
  rune.route({ id: "session-b", serverId: "server-a", directory: "/b" })
  expect(rune.badge().label).toBe("Show Codex usage: Codex · Work · 5h 72%")
  expect(rune.nodes().map(node => node.text)).not.toContain("Work")

  next.resolve(ok({ accounts: [{ ...account("Work", true), windows: [{ minutes: 300, remaining: 64, reset: null }] }] }))
  await rune.jobs[1]
  expect(rune.badge().label).toBe("Show Codex usage: Codex · Work · 5h 64%")
  rune.route({ id: "session-c", serverId: "server-b", directory: "/b" })
  expect(rune.badge().label).toBe("Show Codex usage: Codex Usage")
  await rune.jobs[2]
})

test("Rune reuses limits across sessions in the same workspace and keeps them after a refresh failure", async () => {
  const refresh = Promise.withResolvers<unknown>()
  let initial = true
  const saved = ok({ accounts: [account("Work", true)] })
  const empty = ok({ accounts: [] })
  let reading: unknown = refresh.promise
  const rune = mount((_id, _method, _input, { directory, server }) => {
    if (directory !== "/a" || server !== "server-a") return empty
    return initial ? saved : reading
  })
  await rune.jobs[0]
  initial = false
  rune.route({ id: "session-b", serverId: "server-a", directory: "/a" })
  const opening = rune.trigger()
  expect(rune.nodes().map(node => node.text)).toContain("72% remaining")
  refresh.resolve({ ok: false })
  await opening
  expect(rune.nodes().map(node => node.text)).toContain("Could not refresh Codex limits. Showing last checked values.")
  expect(rune.nodes().map(node => node.text)).toContain("72% remaining")
  reading = ok({ accounts: [{ ...account("Work", true), resetCredits: 0 }] })
  await rune.nodes().find(node => node.text === "Retry")!.onPress!()
  expect(rune.calls.at(-1)?.[2]).toMatchObject({ manual: true, activeOnly: false })
  expect(rune.nodes().map(node => node.text)).toContain("Reset credits: 0")
  expect(rune.nodes().map(node => node.text)).not.toContain("Retry")
  rune.route({ id: "session-c", serverId: "server-a", directory: "/b" })
  expect(rune.nodes().map(node => node.text)).not.toContain("Work")
  rune.route({ id: "session-d", serverId: "server-b", directory: "/a" })
  expect(rune.nodes().map(node => node.text)).not.toContain("Work")
  await Promise.all(rune.jobs)
})

test("Rune confirms credit redemption and reuses the key when a reply is lost", async () => {
  const rune = mount((_id, method) => method === "status"
    ? ok({ accounts: [account("Work", true)] })
    : { ok: false })
  await rune.trigger()
  const useCredit = () => rune.nodes().find(node => node.text === "Use a reset credit")!.onPress!()
  await useCredit()
  expect(rune.calls.filter(([, method]) => method === "redeem")).toHaveLength(0)
  rune.confirm(async () => true)
  await useCredit()
  await useCredit()
  const redemptions = rune.calls.filter(([, method]) => method === "redeem")
  expect(redemptions).toHaveLength(2)
  expect(redemptions[0][2].identity).toBe("Work-workspace")
  expect(redemptions[0][2].idempotencyKey).toBeString()
  expect(redemptions[1][2]).toEqual(redemptions[0][2])
})

test("Rune refreshes an inactive account after redemption even when the popover is closed", async () => {
  const active = account("Work", true)
  const inactive = account("Personal", false)
  const reset = Promise.withResolvers<unknown>()
  const started = Promise.withResolvers<void>()
  let personal = inactive
  const rune = mount((_id, method, input) => {
    if (method === "status") return ok({ accounts: input.activeOnly ? [active] : [active, personal] })
    started.resolve()
    return reset.promise
  })
  await rune.trigger()
  rune.confirm(async () => true)
  const redemption = rune.nodes().filter(node => node.text === "Use a reset credit")[1].onPress!()
  await started.promise
  expect(rune.calls.at(-1)?.[2].id).toBe(inactive.id)
  await rune.badge().onPress!()
  expect(rune.popover()).toBeUndefined()

  personal = { ...inactive, resetCredits: 0, windows: [{ ...inactive.windows[0], remaining: 100 }] }
  reset.resolve(ok({ outcome: "reset" }))
  await redemption

  expect(rune.calls.at(-1)?.slice(1, 3)).toEqual(["status", { activeOnly: false, includeCreditExpiry: false }])
  const labels = rune.nodes().map(node => node.text)
  expect(labels).toContain("100% remaining")
  expect(labels).toContain("Reset credits: 0")
  expect(rune.popover()).toBeUndefined()
})

test("a reset completing after navigation does not refresh the new server", async () => {
  const reset = Promise.withResolvers<unknown>()
  const started = Promise.withResolvers<void>()
  const rune = mount((_id, method) => {
    if (method !== "redeem") return ok({ accounts: [account("Work", true)] })
    started.resolve()
    return reset.promise
  })
  await rune.trigger()
  rune.confirm(async () => true)
  const redemption = rune.nodes().find(node => node.text === "Use a reset credit")!.onPress!()
  await started.promise
  rune.route({ id: "session-b", serverId: "server-b", directory: "/b" })
  await rune.jobs.at(-1)
  const calls = rune.calls.length
  reset.resolve(ok({ outcome: "reset" }))
  await redemption
  expect(rune.calls).toHaveLength(calls)
  expect(rune.calls.find(([, method]) => method === "redeem")?.[3].server).toBe("server-a")
})

test("Rune cancels an active quota poll after the routed OpenAI run finishes", async () => {
  const rune = mount(() => ok({ accounts: [account("Work", true)], refreshAfterMs: 5000 }))
  await rune.jobs[0]
  await rune.trigger()
  expect(rune.calls.slice(1).map(call => call[2])).toEqual([
    { activeOnly: false, includeCreditExpiry: false },
    { activeOnly: false, includeCreditExpiry: true },
  ])
  rune.emit("session.step.started", {
    serverId: "server-a", data: { sessionID: "session-a", model: { providerID: "openai" } },
  })
  expect(rune.timers.size).toBe(1)
  await rune.emit("session.execution.succeeded", {
    serverId: "server-a", data: { data: { sessionID: "session-a" } },
  })
  expect(rune.timers.size).toBe(0)
  expect(rune.calls).toHaveLength(4)
  expect(rune.calls[3][2]).toEqual({ activeOnly: false, includeCreditExpiry: false, background: true })
})

test("Add account starts the routed browser method, retries a redirect and refreshes after success", async () => {
  const requests: any[][] = []
  let completed = false
  const rune = mount((_, method, input) => method === "matchSignIn"
    ? ok(matchSignIn([{ ...account("New", true), label: requests[0][2].label }] as QuotaAccount[],
      { attemptLabel: String(input.attemptLabel) }, new Map()))
    : ok({ accounts: [] }), async (...args) => {
    const [method, path, body] = args
    if (method === "PATCH") return { ok: true }
    requests.push(args)
    if (path.endsWith("/oauth")) return { ok: true, json: { data: { attemptID: "a/b", url: "https://example.test/login", paste: true } } }
    if (method === "GET") return { ok: true, json: { data: { status: completed ? "complete" : "pending" } } }
    completed = body.code === "redirect"
    return { ok: completed }
  })
  await rune.trigger()
  const nodes = rune.nodes()
  expect(nodes.some(node => node.label === "Codex Usage actions" || node.label === "Export all")).toBe(false)
  expect(nodes.find(node => node.text === "Import accounts")?.disabled).toBe(false)
  await nodes.find(node => node.text === "Add account")!.onPress!()
  expect(rune.urls).toEqual(["https://example.test/login"])
  expect(requests[0]).toEqual(["POST", "/api/integration/openai/connect/oauth", { methodID: "chatgpt-browser", label: expect.stringMatching(/^Codex /) },
    { server: "server-a", directory: "/a", timeout: 30 }])
  const press = (label: string) => rune.dialog()!.find(node => node.text === label)!.onPress!()
  await press("Open browser")
  await rune.dialog()!.find(node => node.key === "codex-redirect-toggle")!.onPress!()
  rune.input("bad")
  await press("Continue")
  expect(rune.dialog()!.map(node => node.text)).toContain("Check the full redirect URL and try again.")
  rune.input("redirect")
  await press("Continue")
  expect(rune.dialog()).toBeUndefined()
  expect(requests.at(-1)?.[1]).toEndWith("/a%2Fb")
  expect(rune.calls.at(-1)?.[2]).toEqual({ activeOnly: false, includeCreditExpiry: true })
})

test("Retry reports when the selected sign-in still cannot be read", async () => {
  const failed = { ...account("Work", false), state: "unavailable", windows: [],
    description: "Could not read sign-in. Retry or reconnect." }
  const rune = mount(() => ok({ accounts: [account("Personal", true), failed] }))
  await rune.trigger()
  await rune.nodes().find(node => node.text === "Retry")!.onPress!()
  expect(rune.calls.filter(call => call[2].manual)).toHaveLength(1)
  expect(rune.nodes().map(node => node.text)).toContain(`Retry failed. ${failed.description}`)
  await rune.nodes().find(node => node.text === "Retry")!.onPress!()
  expect(rune.notices).toEqual(["Checking Work…", "Checking Work…"])
  expect(rune.errors).toEqual([`Work: ${failed.description}`, `Work: ${failed.description}`])
})

test("failed account fetch offers Retry first and recovers without reconnecting", async () => {
  const ready = account("Work", true)
  const failed = { ...ready, state: "unavailable", windows: [] }
  const retry = Promise.withResolvers<unknown>()
  const rune = mount((_, method, input) => {
    expect(method).toBe("status")
    return input.manual ? retry.promise : ok({ accounts: [failed] })
  })
  await rune.trigger()
  const buttons = rune.nodes().filter(node => node.text === "Retry" || node.text === "Reconnect")
  expect(buttons.map(node => node.text)).toEqual(["Retry", "Reconnect"])
  const first = buttons[0].onPress!()
  expect(rune.nodes().map(node => node.text)).toContain("Retrying…")
  expect(rune.notices).toEqual(["Checking Work…"])
  const second = buttons[0].onPress!()
  expect(rune.calls.filter(call => call[2].manual)).toHaveLength(1)
  retry.resolve(ok({ accounts: [ready] }))
  await Promise.all([first, second])
  expect(rune.notices).toEqual(["Checking Work…", "Work: limits refreshed."])
  const text = rune.nodes().map(node => node.text)
  expect(text).toContain("72% remaining")
  expect(text).not.toContain("Retry")
  expect(text).not.toContain("Reconnect")
  expect(rune.urls).toEqual([])
})

test("Reconnect replaces only the selected matching account and keeps other sign-ins separate", async () => {
  const identity = JSON.stringify(["owner@example.test", "work"])
  for (const [previous, email, workspace, replace] of [
    [identity, "owner@example.test", "work", true],
    [identity, "owner@example.test", "personal", false],
    [identity, "other@example.test", "work", false],
    ["", "owner@example.test", "work", false],
  ] as const) {
    const old = { ...account("Old", true), identity: previous, state: "unavailable" }
    const duplicate = { ...account("Existing", false), identity }
    const fresh = { ...account("New", false), email, identity: JSON.stringify([email, workspace]) }
    const writes: unknown[] = []
    const rune = mount((_, method, input) => method === "reconnectPlan"
      ? ok(reconnectPlan([old, duplicate, fresh] as QuotaAccount[], input as ReconnectRequest))
      : ok({ accounts: [old, duplicate] }),
      async (method, path, body) => {
        if (path.endsWith("/oauth")) {
          fresh.label = body.label
          return { ok: true, json: { data: { attemptID: "attempt", url: "https://example.test/login" } } }
        }
        if (method === "GET") return { ok: true, json: { data: { status: "complete" } } }
        writes.push([method, path, body])
        return { ok: true }
      })
    await rune.trigger()
    await rune.nodes().find(node => node.text === "Reconnect")!.onPress!()
    await [...rune.timers][0]()
    expect(writes).toEqual(replace ? [
      ["PATCH", "/api/credential/New", { label: "Old" }],
      ["POST", "/api/credential/New/activate", null],
      ["DELETE", "/api/credential/Old", null],
    ] : [["PATCH", "/api/credential/New", { label: email }]])
  }
})

test("a late reconnect attempt is cancelled on its original server after navigation", async () => {
  const requests: any[][] = []
  let resolve!: (value: unknown) => void
  const row = { ...account("Old", true), state: "reconnect" }
  const rune = mount(() => ok({ accounts: [row] }), async (...args) => {
    requests.push(args)
    if (args[0] === "POST") return new Promise(done => { resolve = done })
    return { ok: true }
  })
  await rune.trigger()
  const start = rune.nodes().find(node => node.text === "Reconnect")!.onPress!()
  rune.route({ id: "other", directory: "/b", serverId: "server-b" })
  resolve({ ok: true, json: { data: { attemptID: "late", url: "https://example.test", paste: true } } })
  await start
  expect(rune.urls).toEqual([])
  expect(requests[0][2]).toEqual({ methodID: "chatgpt-browser", label: expect.stringMatching(/^Codex /) })
  expect(requests.at(-1)).toEqual(["DELETE", "/api/integration/openai/connect/oauth/late", null,
    { server: "server-a", directory: "/a", timeout: 30 }])
})

test("Rune popover shows closest next reset with local time when multiple accounts exist", async () => {
  const min = 60_000
  const now = 1_000
  const a = {
    ...account("Work", true),
    windows: [
      { minutes: 300, remaining: 0, reset: now + 291 * min },
      { minutes: 10080, remaining: 68, reset: now + 9_000 * min },
    ],
  }
  const b = {
    ...account("Personal", false),
    windows: [
      { minutes: 300, remaining: 0, reset: now + 283 * min },
      { minutes: 10080, remaining: 68, reset: now + 8_000 * min },
    ],
  }
  let rows = [a]
  const rune = mount(() => ok({ accounts: rows }))
  await rune.trigger()
  expect(rune.nodes().map(node => node.text)).toContain("Codex Usage")

  expect(rune.nodes().some(node => /^(5h|Weekly) reset in/.test(node.text ?? ""))).toBe(false)
  rows = [a, b]
  await rune.trigger()
  expect(rune.nodes().map(node => node.text)).toContain("Codex Usage")
  expect(rune.nodes().map(node => node.text)).toContain(`5h reset in 4h 43m · time:${now + 283 * min} · 1 account`)
  expect(rune.nodes().map(node => node.text)).toContain(`Weekly reset in 5d 13h · dateTime:${now + 8000 * min} · 1 account`)

  rows = [
    { ...a, windows: [
      { minutes: 300, remaining: 89, reset: now + 77 * min },
      { minutes: 10080, remaining: 5, reset: now + 2460 * min },
    ] },
    { ...b, windows: [
      { minutes: 300, remaining: 18, reset: now + 74 * min },
      { minutes: 10080, remaining: 0, reset: now + 6360 * min },
    ] },
  ]
  await rune.trigger()
  expect(rune.nodes().map(node => node.text)).toContain(`5h reset in 1h 17m · time:${now + 77 * min} · 1 account`)
  expect(rune.nodes().map(node => node.text)).toContain(`Weekly reset in 1d 17h · dateTime:${now + 2460 * min} · 1 account`)

  rows = [a, b].map(row => ({ ...row, windows: [{ minutes: 300, remaining: 0, reset: now + 1440 * min }] }))
  await rune.trigger()
  expect(rune.nodes().map(node => node.text)).toContain(`5h reset in 1d 0h · dateTime:${now + 1440 * min} · 2 accounts`)
  expect(rune.nodes().some(node => node.text?.startsWith("Weekly reset in"))).toBe(false)

  rows = [a, b].map(row => ({ ...row, windows: [{ minutes: 10080, remaining: 0, reset: now + 90 * min }] }))
  await rune.trigger()
  expect(rune.nodes().map(node => node.text)).toContain(`Weekly reset in 1h 30m · time:${now + 90 * min} · 2 accounts`)
  expect(rune.nodes().some(node => node.text?.startsWith("5h reset in"))).toBe(false)
})

test("closed desktop badge picks up inactive quota changes from the scoped cache", async () => {
  let other = 100
  const app = mount(() => ok({ accounts: [20, other].map((remaining, i) => ({
    ...account(String(i), !i), windows: [
      { minutes: 300, remaining, reset: null }, { minutes: 10080, remaining: 90, reset: null },
    ],
  })) }))
  await app.jobs[0]
  expect(app.badge().label).toContain("5h 60% · 2/2 ready")
  other = 0
  await app.emit("rpc.opencode-codex-toolkit.quota.updated", { serverId: "server-a", directory: "/a" })
  expect(app.calls.at(-1)?.[2]).toMatchObject({ cached: true, activeOnly: false })
  expect(app.badge().label).toContain("5h 10% · 1/2 ready")
  expect(app.nodes().map(node => node.text)).toContain("1 of 2 accounts ready · 1 exhausted")
})

test("native popover uses automatic updates scoped to the routed server and directory", async () => {
  const app = mount(() => ok({ accounts: [account("Work", true)] }))
  await app.jobs[0]
  await app.trigger()
  expect(app.nodes().some(node => node.label === "Refresh quota" || node.text === "↻")).toBe(false)
  const update = "rpc.opencode-codex-toolkit.quota.updated"
  const before = app.calls.length
  await app.emit(update, { serverId: "server-b", directory: "/a" })
  await app.emit(update, { serverId: "server-a", directory: "/b" })
  expect(app.calls.length).toBe(before)
  await app.emit(update, { serverId: "server-a", directory: "/a" })
  expect(app.calls.at(-1)?.[2]).toMatchObject({ cached: true, activeOnly: false })
})
