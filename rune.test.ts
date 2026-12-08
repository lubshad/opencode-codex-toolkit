import { expect, test } from "bun:test"
import { readFileSync } from "node:fs"
import { runInNewContext } from "node:vm"

const source = readFileSync(new URL("./rune/init.js", import.meta.url), "utf8")
const account = (label: string, active: boolean) => ({
  id: label, identity: `${label}-workspace`, label, active, state: "ready", resetCredits: 1,
  windows: [{ minutes: 300, remaining: 72, reset: null }],
})
type Call = [string, string, Record<string, unknown>, { server: string; directory: string }]
const ok = (output: unknown) => ({ ok: true, json: { output } })
type Node = { text?: string; onPress?: () => Promise<void>; children?: Node[] }

function mount(reply: (...call: Call) => unknown) {
  const calls: Call[] = []
  const jobs: Promise<unknown>[] = []
  const events = new Map<string, (...args: any[]) => any>()
  const timers = new Set<() => Promise<void>>()
  const signal = (key: string) => ({ Connect(fn: (...args: any[]) => unknown) { events.set(key, fn) } })
  let session = { id: "session-a", serverId: "server-a", directory: "/a" }
  let dialog = ""
  let confirm = async () => false
  let slot: { at: string; render(view: unknown, props: unknown): Node }
  let command: { slash: { name: string }; run(): Promise<void> }
  let panel: { render(view: unknown): Node }
  const view = { Memo: (_key: string, _version: string, build: () => Node) => build() }
  const module = { exports: (_ctx: unknown) => {} }
  runInNewContext(source, {
    module,
    require(name: string) {
      if (name === "@opencode/plugin") return { defineWindow: (setup: unknown) => setup }
      if (name === "@opencode/ui") return {
        button: (props: Node) => props,
        text: (text: string) => ({ text }),
        col: (_props: Node, children: Node[]) => ({ children }),
      }
      throw new Error(`Unexpected Rune module ${name}`)
    },
    task: {
      spawn(fn: () => Promise<unknown>) { jobs.push(fn()) },
      delay(_seconds: number, fn: () => Promise<void>) { timers.add(fn); return fn },
      cancel(fn: () => Promise<void>) { timers.delete(fn) },
    },
  })
  module.exports({
    services: {
      Sessions: { Routed: () => session, RoutedChanged: signal("route") },
      Server: {
        IsLive: () => true, CanWrite: () => true, Connected: signal("connected"), OnEvent: signal,
        RpcAsync: async (...call: Call) => { calls.push(call); return reply(...call) },
      },
      Dialog: {
        IsOpen: (id: string) => dialog === id,
        Open: (id: string) => { dialog = id },
        Close: () => { dialog = "" },
        ConfirmAsync: () => confirm(),
      },
      System: { RandomId: () => crypto.randomUUID() },
      Toast: { Info() {}, Success() {}, Error() {} },
      I18n: { Locale: () => ({ id: "en" }) },
    },
    CreateSignal: () => ({ Fire() {}, Version: () => 1 }),
    AddSlot: (spec: typeof slot) => { slot = spec },
    AddDialog: (spec: typeof panel) => { panel = spec },
    AddCommand: (spec: typeof command) => { command = spec },
    Disposing: signal("dispose"),
  })
  function flatten(node: Node): Node[] { return [node, ...(node.children ?? []).flatMap(flatten)] }
  return {
    calls, jobs, timers,
    emit: (name: string, data?: unknown) => events.get(name)!(data),
    route(next: typeof session) { session = next; events.get("route")!() },
    confirm(fn: () => Promise<boolean>) { confirm = fn },
    badge: () => slot.render(view, { sessionId: session.id, active: true }),
    trigger: () => { expect(slot.at).toBe("session.header"); expect(command.slash.name).toBe("codex"); return command.run() },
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
  expect(rune.badge().text).toBe("Codex · Work · 5h 72%")
  await rune.trigger()
  expect(rune.nodes().map(node => node.text)).toContain("5h: 72% remaining")
  await rune.nodes().find(node => node.text === "Switch to this account")!.onPress!()
  expect(rune.calls).toContainEqual(["opencode-codex-toolkit.quota", "switchAccount", { id: "Personal" }, {
    server: "server-a", directory: "/a", timeout: 30,
  }])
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
  expect(rune.badge().text).toContain("New")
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

test("Rune cancels an active quota poll after the routed OpenAI run finishes", async () => {
  const rune = mount(() => ok({ accounts: [account("Work", true)], refreshAfterMs: 5000 }))
  await rune.jobs[0]
  rune.emit("session.step.started", {
    serverId: "server-a", data: { sessionID: "session-a", model: { providerID: "openai" } },
  })
  expect(rune.timers.size).toBe(1)
  await rune.emit("session.execution.succeeded", {
    serverId: "server-a", data: { data: { sessionID: "session-a" } },
  })
  expect(rune.timers.size).toBe(0)
  expect(rune.calls).toHaveLength(2)
  expect(rune.calls[1][2]).toEqual({ activeOnly: true, includeCreditExpiry: false })
})
