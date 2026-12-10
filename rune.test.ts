import { expect, test } from "bun:test"
import { readFileSync } from "node:fs"
import { runInNewContext } from "node:vm"
import { createRequire } from "node:module"

const source = readFileSync(new URL("./rune/init.js", import.meta.url), "utf8")
const requireRune = createRequire(new URL("./rune/init.js", import.meta.url))
const account = (label: string, active: boolean) => ({
  id: label, identity: `${label}-workspace`, label, active, state: "ready", resetCredits: 1,
  windows: [{ minutes: 300, remaining: 72, reset: null }],
})
type Call = [string, string, Record<string, unknown>, { server: string; directory: string }]
const ok = (output: unknown) => ({ ok: true, json: { output } })
type Node = { key?: string; text?: string; onPress?: () => Promise<void>; children?: Node[] }

function mount(reply: (...call: Call) => unknown, request = async (...args: any[]): Promise<any> => ({ ok: false })) {
  const calls: Call[] = []
  const jobs: Promise<unknown>[] = []
  const events = new Map<string, (...args: any[]) => any>()
  const timers = new Set<() => Promise<void>>()
  const signal = (key: string) => ({ Connect(fn: (...args: any[]) => unknown) { events.set(key, fn) } })
  let session = { id: "session-a", serverId: "server-a", directory: "/a" }
  let narrow = false
  let popover: { id: string; anchorKey: string; side: string; align: string } | undefined
  let confirm = async () => false
  let menu: { anchorKey: string; items: { id: string; title: string }[] } | undefined
  let slot: { at: string; order: number; render(view: unknown, props: unknown): Node }
  let command: { slash: { name: string }; run(): Promise<void> }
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
    icon: () => ({}), iconButton: (props: Node) => props, button: (props: Node) => props, field: (props: Node) => props,
    text: (text: string) => ({ text }), col: container, row: container, box: container, divider: () => ({}),
  }
  function load(name: string): unknown {
    if (name === "@opencode/plugin") return { defineWindow: (setup: unknown) => setup }
    if (name === "@opencode/ui") return ui
    if (name !== "./accounts") return requireRune(name)
    const module = { exports: {} }
    runInNewContext(readFileSync(new URL("./rune/accounts.js", import.meta.url), "utf8"), { module, require: load, task })
    return module.exports
  }
  runInNewContext(source, { module, require: load, task })
  let dialogID: string | undefined
  let dialog: { render(view: unknown): Node; onDismiss(): void }
  const urls: string[] = []
  let text = ""
  module.exports({
    services: {
      Servers: { Endpoint: () => ({ sameMachine: true }) },
      Sessions: { Routed: () => session, RoutedChanged: signal("route") },
      Server: {
        IsLive: () => true, CanWrite: () => true, Connected: signal("connected"), OnEvent: signal,
        RequestAsync: request, EncodeUri: encodeURIComponent,
        RpcAsync: async (...call: Call) => { calls.push(call); return reply(...call) },
      },
      Popover: {
        IsOpen: (id: string) => popover?.id === id,
        Open: (spec: typeof popover) => { popover = spec },
        Close: () => { popover = undefined },
      },
      Menu: { OpenAsync: (spec: typeof menu) => { menu = spec; return "switch" } },
      Layout: { Narrow: () => narrow },
      Dialog: {
        AnyOpen: () => !!dialogID, IsOpen: (id: string) => dialogID === id,
        Open: (id: string) => { dialogID = id }, Close: () => { dialogID = undefined },
        ConfirmAsync: () => confirm(),
      },
      System: { OpenExternal: (url: string) => urls.push(url), RandomId: () => crypto.randomUUID(), Now: () => 1_000 },
      Toast: { Info() {}, Success() {}, Error() {} },
      I18n: { Locale: () => ({ id: "en" }) },
    },
    CreateSignal: () => ({ Fire() {}, Version: () => 1 }),
    CreateEditor: () => ({ Focus() {}, Text: () => text, SetText: (value: string) => { text = value }, Version: () => 1 }),
    AddDialog(spec: typeof dialog) { dialog = spec },
    AddSlot: (spec: typeof slot) => { slot = spec },
    AddPopover: (spec: typeof panel) => { panel = spec },
    AddCommand: (spec: typeof command) => { command = spec },
    Disposing: signal("dispose"),
  })
  function flatten(node: Node): Node[] { return [node, ...(node.children ?? []).flatMap(flatten)] }
  function badge() { return slot.render(view, { sessionId: session.id, active: true }).children![0] }
  return {
    calls, jobs, timers, urls,
    input(value: string) { text = value },
    dialog: () => dialogID ? flatten(dialog.render(view)) : undefined,
    dismiss() { dialogID = undefined; dialog.onDismiss() },
    emit: (name: string, data?: unknown) => events.get(name)!(data),
    route(next: typeof session) { session = next; events.get("route")!() },
    confirm(fn: () => Promise<boolean>) { confirm = fn },
    badge, slot: () => slot, popover: () => popover, menu: () => menu,
    setNarrow() { narrow = true },
    trigger: () => { expect(command.slash.name).toBe("codex"); return command.run() },
    nodes: () => flatten(panel.render(view)),
  }
}

test("Rune opens Codex Usage and switches accounts through the routed server", async () => {
  const a = account("Work", true)
  const b = account("Personal", false)
  const rune = mount((_id, method, input) => method === "status"
    ? ok({ accounts: input.activeOnly ? [a] : [a, b] })
    : ok({}))
  await rune.jobs[0]
  expect(rune.badge().children?.map(node => node.text)).toEqual(["Codex · Work · 5h 72%", "▾"])
  expect(rune.slot()).toMatchObject({ at: "session.header", order: 9 })
  await rune.badge().onPress!()
  expect(rune.popover()).toMatchObject({ anchorKey: rune.badge().key, side: "bottom", align: "end" })
  await rune.badge().onPress!()
  expect(rune.popover()).toBeUndefined()
  await rune.trigger()
  expect(rune.popover()?.anchorKey).toBe(rune.badge().key)
  expect(rune.nodes().map(node => node.text)).toContain("72% remaining")
  await rune.nodes().find(node => node.key === "codex-toolkit-account-menu-Personal")!.onPress!()
  expect(rune.menu()).toMatchObject({
    anchorKey: "codex-toolkit-account-menu-Personal",
    items: [{ id: "switch", title: "Switch to this account" }, { id: "export", title: "Export account" }],
  })
  expect(rune.calls).toContainEqual(["opencode-codex-toolkit.quota", "switchAccount", { id: "Personal" }, {
    server: "server-a", directory: "/a", timeout: 30,
  }])
  rune.setNarrow()
  await rune.trigger()
  expect(rune.popover()?.anchorKey).toBe("narrow-location")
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
  expect(rune.calls[1][2]).toEqual({ activeOnly: false, includeCreditExpiry: true })
  rune.emit("session.step.started", {
    serverId: "server-a", data: { sessionID: "session-a", model: { providerID: "openai" } },
  })
  expect(rune.timers.size).toBe(1)
  await rune.emit("session.execution.succeeded", {
    serverId: "server-a", data: { data: { sessionID: "session-a" } },
  })
  expect(rune.timers.size).toBe(0)
  expect(rune.calls).toHaveLength(3)
  expect(rune.calls[2][2]).toEqual({ activeOnly: true, includeCreditExpiry: false })
})

test("Add account starts the routed browser method, retries a redirect and refreshes after success", async () => {
  const requests: any[][] = []
  let completed = false
  const rune = mount(() => ok({ accounts: [] }), async (...args) => {
    const [method, path, body] = args
    requests.push(args)
    if (path.endsWith("/oauth")) return { ok: true, json: { data: { attemptID: "a/b", url: "https://example.test/login", paste: true } } }
    if (method === "GET") return { ok: true, json: { data: { status: completed ? "complete" : "pending" } } }
    completed = body.code === "redirect"
    return { ok: completed }
  })
  await rune.trigger()
  await rune.nodes().find(node => node.text === "Add account")!.onPress!()
  expect(rune.urls).toEqual(["https://example.test/login"])
  expect(requests[0]).toEqual(["POST", "/api/integration/openai/connect/oauth", { methodID: "chatgpt-browser" },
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
  expect(requests[0][2]).toEqual({ methodID: "chatgpt-browser", label: "Old (browser)" })
  expect(requests.at(-1)).toEqual(["DELETE", "/api/integration/openai/connect/oauth/late", null,
    { server: "server-a", directory: "/a", timeout: 30 }])
})
