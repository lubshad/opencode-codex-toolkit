import { expect, test } from "bun:test"
import { mkdtemp, readdir, rm, stat, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { execFileSync, spawn } from "node:child_process"
import { createInterface } from "node:readline"
import { createRequire } from "node:module"
import { readFileSync } from "node:fs"
import { runInNewContext } from "node:vm"
import type { OpenCodeClient } from "@opencode/client"
import { exportBackup, readBackup } from "../accounts/transfer-client"
import { transferLimit } from "../accounts/transfer"

const rune = createRequire(new URL("../../rune/init.js", import.meta.url))
const module = { exports: undefined as any }
runInNewContext(readFileSync(new URL("../../rune/accounts.js", import.meta.url), "utf8"), {
  module, require: (name: string) => name === "@opencode/ui" ? {} : rune(name),
})
const entry = { id: "fixture", label: "Test", active: true, integrationID: "openai",
  value: { methodID: "chatgpt-browser", type: "oauth", access: "fixture", refresh: "fixture", expires: 1000 } }
const bundle = JSON.stringify([entry], null, 2) + "\n"
const node = process.execPath.includes("bun") ? "node" : process.execPath

function spawnBridge({ args }: { args: string[] }, onPrepared?: () => void) {
  const child = spawn(node, args)
  child.stdin.on("error", () => {})
  const stdout = createInterface({ input: child.stdout })
  const done = new Promise(resolve => {
    child.on("close", code => resolve({ code }))
    child.on("error", () => resolve({}))
  })
  return {
    WaitAsync: () => done,
    Output: { Connect(listener: (stream: string, line: string) => void) {
      const receive = (line: string) => {
        if (line === "prepared") onPrepared?.()
        listener("stdout", line)
      }
      stdout.on("line", receive)
      return { Disconnect: () => stdout.off("line", receive) }
    } },
    Write(text: string, close: boolean) {
      if (child.stdin.destroyed || child.stdin.writableEnded) return false
      if (close) child.stdin.end(text)
      else child.stdin.write(text)
      return true
    },
  }
}

test("Native desktop and TUI reject oversized backup files and do not leave partial exports", async () => {
  const directory = await mkdtemp(join(tmpdir(), "codex-transfer-limit-"))
  const { fileBridge } = rune("./workflows")
  const input = join(directory, "large.json")
  const output = join(directory, "new.json")
  const oversized = "é".repeat(transferLimit / 2 + 1)
  const server = { rpc: () => ({ exportAccount: async () => ({ bundle: oversized }) }) } as unknown as OpenCodeClient
  const bridge = (action: string, path: string, contents = "") =>
    execFileSync(process.execPath.includes("bun") ? "node" : process.execPath,
      ["--input-type=commonjs", "-e", fileBridge, "--", action, path], { input: contents, encoding: "utf8", stdio: "pipe" })
  try {
    await writeFile(input, oversized)
    await expect(readBackup(input)).rejects.toThrow("Invalid account backup")
    expect(() => bridge("read", input)).toThrow()
    await expect(exportBackup(server, entry.id, output, "new", new AbortController().signal)).rejects.toThrow("Invalid account backup")
    expect(() => bridge("write", output, JSON.stringify(oversized) + "\ncommit\n")).toThrow()
    await expect(stat(output)).rejects.toMatchObject({ code: "ENOENT" })
  } finally { await rm(directory, { recursive: true, force: true }) }
})

for (const endpoint of ["http://127.0.0.1:4000", "https://server.example.test"]) {
  test("Native desktop and TUI exchange a private single-account backup via " + endpoint, async () => {
    const directory = await mkdtemp(join(tmpdir(), "rune-transfer-"))
    const target = { serverId: "connected", directory: "/project" }
    const path = join(directory, "selected.json")
    let selected: string | null = path
    let url = endpoint
    let confirm = false
    let created = false
    let exports = 0
    let current = true
    let beforeFetch: () => Promise<void> = async () => {}
    let onPrepared: (() => void) | undefined
    const requests: string[] = []
    const messages: string[] = []
    const desktop = { rpc: () => ({ exportAccount: async () => ({ bundle }) }) } as unknown as OpenCodeClient
    const services = {
      App: { Platform: "macos" },
      Servers: { Endpoint: (id: string) => id === target.serverId && { url } },
      Workspace: { PickFileAsync: async () => selected && [selected] },
      Process: { Spawn: (spec: { args: string[] }) => spawnBridge(spec, onPrepared), RunAsync({ args, stdin }: { args: string[]; stdin?: string }) {
        if (args.at(-2) === "pick") return { ok: true, stdout: selected || "" }
        return { ok: true, stdout: execFileSync(process.execPath.includes("bun") ? "node" : process.execPath, args,
          { input: stdin, encoding: "utf8" }) }
      } },
      Dialog: { ConfirmAsync: () => confirm, IsOpen: () => false },
      Server: { CanWrite: () => true, EncodeUri: encodeURIComponent,
        async RequestAsync(method: string, path: string, body: any, options: any) {
          expect(options.server).toBe(target.serverId)
          expect(options.directory).toBe(target.directory)
          requests.push(method + " " + path)
          if (path === "/api/credential") {
            expect(body).toEqual({ ...(created ? {} : { id: entry.id }), integrationID: entry.integrationID, label: entry.label, value: entry.value, activate: false })
            created = true
          }
          return { ok: true, json: { data: { id: entry.id } } }
        } },
      Toast: { Success: (s: string) => messages.push(s), Error: (s: string) => messages.push(s) }, Popover: { Close() {} },
    }
    const actions = module.exports({ services, AddDialog() {} }, {
      current: () => current, refresh() {}, changed: { Fire() {} },
      rpc: async (_: unknown, method: string) => {
        if (method !== "exportAccount") return created ? [entry] : []
        exports++
        await beforeFetch()
        return { bundle }
      },
    })
    try {
      await exportBackup(desktop, entry.id, path, "new", new AbortController().signal)
      await actions.transfer(target)
      expect(requests).toEqual(["POST /api/credential", "PATCH /api/credential/fixture", "POST /api/credential/fixture/activate"])
      await actions.transfer(target)
      expect(messages.at(-1)).toContain("skipped")
      await writeFile(path, "malformed")
      await actions.transfer(target)
      expect(messages.at(-1)).toContain("containing one or more ChatGPT accounts")
      await actions.transfer(target, entry)
      expect(await readBackup(path)).toBe("malformed")
      expect(exports).toBe(0)
      confirm = true
      await actions.transfer(target, entry)
      expect(exports).toBe(1)
      expect(await readBackup(path)).toBe(bundle)
      if (process.platform !== "win32") expect((await stat(path)).mode & 0o777).toBe(0o600)
      selected = join(directory, "missing", "backup.json")
      await actions.transfer(target, entry)
      expect(exports).toBe(1)
      expect(messages.at(-1)).toContain("folder is writable")

      selected = join(directory, "cancelled.json")
      beforeFetch = async () => {
        expect((await stat(selected!)).size).toBe(0)
        current = false
      }
      await actions.transfer(target, entry)
      expect(exports).toBe(2)
      expect(await readdir(directory)).toEqual(["selected.json"])
      current = true
      beforeFetch = async () => {}
      selected = path
      await writeFile(path, "Keep this backup")
      onPrepared = () => {
        current = false
        actions.close()
      }
      await actions.transfer(target, entry)
      expect(exports).toBe(3)
      expect(await readBackup(path)).toBe("Keep this backup")
      expect(await readdir(directory)).toEqual(["selected.json"])
      current = true
      selected = null
      const before = messages.length
      await actions.transfer(target)
      await actions.transfer(target, entry)
      expect(messages.length).toBe(before)
      url = "http://remote.example.test"
      await actions.transfer(target)
      expect(messages.at(-1)).toContain("requires HTTPS")
    } finally { await rm(directory, { recursive: true, force: true }) }
  })
}

test("Rune imports a multi-account backup alongside a single-account file without switching accounts", async () => {
  const directory = await mkdtemp(join(tmpdir(), "rune-batch-import-"))
  const batch = join(directory, "batch.json")
  const single = join(directory, "single.json")
  const older = { ...entry, id: "older", value: { ...entry.value, methodID: "chatgpt-token-sharing" } }
  const requests: string[] = []
  const messages: string[] = []
  const saved = new Set(["destination"])
  const target = { serverId: "connected", directory }
  const paths = [batch, single]
  let failRename = ""
  const services = {
    App: { Platform: "macos" },
    Servers: { Endpoint: () => ({ url: "https://server.example.test" }) },
    Workspace: { PickFileAsync: async (options: { multiple: boolean }) => {
      expect(options.multiple).toBe(true)
      return paths
    } },
    Process: { RunAsync({ args }: { args: string[] }) {
      return { ok: true, stdout: execFileSync(process.execPath.includes("bun") ? "node" : process.execPath, args,
        { input: "", encoding: "utf8" }) }
    } },
    Server: { CanWrite: () => true, EncodeUri: encodeURIComponent,
      async RequestAsync(method: string, path: string, body: { id?: string; activate?: boolean } | null) {
        if (method === "POST" && !body?.id) return { ok: true, json: { data: { id: "staged" } } }
        if (method === "DELETE" && path.endsWith("/staged")) return { ok: true }
        requests.push(method === "POST" && body?.id ? `create ${body.id}` : `${method} ${path}`)
        if (method === "POST") {
          expect(body?.activate).toBe(false)
          saved.add(body!.id!)
        }
        return { ok: path !== failRename, json: { data: { id: body?.id, active: false } } }
      },
    },
    Toast: { Success: (s: string) => messages.push(s), Error: (s: string) => messages.push(s) }, Popover: { Close() {} },
  }
  const actions = module.exports({ services, AddDialog() {} }, {
    current: () => true, refresh() {}, changed: { Fire() {} },
    rpc: async (_target: unknown, method: string, input: { newID: string }) => method === "matchSignIn"
      ? { newID: input.newID, skip: input.newID === "staged" }
      : [...saved].map(id => ({ id, active: id === "destination" })),
  })
  try {
    await writeFile(batch, JSON.stringify([entry, older]))
    await writeFile(single, bundle)
    await actions.transfer(target)
    expect(requests).toEqual([])
    expect(messages.at(-1)).toContain("duplicate accounts")
    await writeFile(single, "invalid")
    await actions.transfer(target)
    expect(requests).toEqual([])
    expect(messages.at(-1)).toContain("one or more ChatGPT accounts")
    await writeFile(single, JSON.stringify([{ ...entry, id: "third" }]))
    await actions.transfer(target)
    expect(requests).toEqual([
      "create fixture", "PATCH /api/credential/fixture", "create older", "PATCH /api/credential/older", "create third", "PATCH /api/credential/third",
    ])
    expect(messages.at(-1)).toContain("3 accounts imported.")
    requests.length = 0
    await actions.transfer(target)
    expect(requests).toEqual([])
    expect(messages.at(-1)).toContain("skipped")

    saved.clear()
    saved.add("destination")
    failRename = "/api/credential/older"
    await actions.transfer(target)
    expect(requests).toEqual(["create fixture", "PATCH /api/credential/fixture", "create older", "PATCH /api/credential/older"])
    expect(messages.at(-1)).toContain("Saved 2 of 3 accounts.")

    // With no destination selection, restore the source's active browser sign-in first.
    saved.clear()
    requests.length = 0
    failRename = ""
    await writeFile(batch, JSON.stringify([older, { ...entry, active: false }]))
    await actions.transfer(target)
    expect(requests).toEqual([
      "create third", "PATCH /api/credential/third", "create older", "PATCH /api/credential/older", "create fixture", "PATCH /api/credential/fixture",
    ])
  } finally { await rm(directory, { recursive: true, force: true }) }
})
