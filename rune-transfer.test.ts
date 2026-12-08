import { expect, test } from "bun:test"
import { mkdtemp, rm, stat, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { execFileSync } from "node:child_process"
import { createRequire } from "node:module"
import { readFileSync } from "node:fs"
import { runInNewContext } from "node:vm"
import type { OpenCodeClient } from "@opencode/client"
import { exportBackup, readBackup } from "./account-transfer-client"

const rune = createRequire(new URL("./rune/init.js", import.meta.url))
const module = { exports: undefined as any }
runInNewContext(readFileSync(new URL("./rune/accounts.js", import.meta.url), "utf8"), {
  module, require: (name: string) => name === "@opencode/ui" ? {} : rune(name),
})
const entry = { id: "fixture", label: "Test", active: true, integrationID: "openai",
  value: { methodID: "chatgpt-browser", type: "oauth", access: "fixture", refresh: "fixture", expires: 1000 } }
const bundle = JSON.stringify([entry], null, 2) + "\n"

for (const endpoint of ["http://127.0.0.1:4000", "https://server.example.test"]) {
  test("Rune and Desktop exchange a private single-account backup via " + endpoint, async () => {
    const directory = await mkdtemp(join(tmpdir(), "rune-transfer-"))
    const target = { serverId: "connected", directory: "/project" }
    const path = join(directory, "selected.json")
    let selected: string | null = path
    let url = endpoint
    let confirm = false
    let created = false
    const requests: string[] = []
    const messages: string[] = []
    const desktop = { rpc: () => ({ exportAccount: async () => ({ bundle }) }) } as unknown as OpenCodeClient
    const services = {
      App: { Platform: "macos" },
      Servers: { Endpoint: (id: string) => id === target.serverId && { url } },
      Workspace: { PickFileAsync: async () => selected && [selected] },
      Process: { RunAsync({ args, stdin }: { args: string[]; stdin: string }) {
        if (args.at(-2) === "pick") return { ok: true, stdout: selected || "" }
        return { ok: true, stdout: execFileSync(process.execPath.includes("bun") ? "node" : process.execPath, args,
          { input: stdin, encoding: "utf8" }) }
      } },
      Dialog: { ConfirmAsync: () => confirm },
      Server: { CanWrite: () => true, EncodeUri: encodeURIComponent,
        async RequestAsync(method: string, path: string, body: any, options: any) {
          expect(options.server).toBe(target.serverId)
          expect(options.directory).toBe(target.directory)
          requests.push(method + " " + path)
          if (path === "/api/credential") {
            expect(body).toEqual({ id: entry.id, integrationID: entry.integrationID, label: entry.label, value: entry.value, activate: false })
            created = true
          }
          return { ok: true, json: { data: { id: entry.id } } }
        } },
      Toast: { Success: (s: string) => messages.push(s), Error: (s: string) => messages.push(s) }, Popover: { Close() {} },
    }
    const actions = module.exports({ services, AddDialog() {} }, {
      current: () => true, refresh() {}, changed: { Fire() {} },
      rpc: async (_: unknown, method: string) => method === "exportAccount" ? { bundle } : created ? [entry] : [],
    })
    try {
      await exportBackup(desktop, entry.id, path, "new", new AbortController().signal)
      await actions.transfer(target)
      expect(requests).toEqual(["POST /api/credential", "PATCH /api/credential/fixture", "POST /api/credential/fixture/activate"])
      await actions.transfer(target)
      expect(messages.at(-1)).toContain("already on this server")
      await writeFile(path, "malformed")
      await actions.transfer(target)
      expect(messages.at(-1)).toContain("containing one ChatGPT account")
      await actions.transfer(target, entry)
      expect(await readBackup(path)).toBe("malformed")
      confirm = true
      await actions.transfer(target, entry)
      expect(await readBackup(path)).toBe(bundle)
      if (process.platform !== "win32") expect((await stat(path)).mode & 0o777).toBe(0o600)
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
