import assert from "node:assert/strict"
import { mock, test } from "bun:test"
import { mkdtemp, readFile, readdir, rm, stat, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { parseTransfer } from "./account-transfer"
import { exportBackup } from "./account-transfer-client"

let handlers: any
let client: any
let savePath: string
let serverURL = "http://localhost:1234"
mock.module("electron", () => ({
  BrowserWindow: { fromId: () => ({}) },
  dialog: { showOpenDialog: async () => ({ canceled: false, filePaths: [savePath] }), showSaveDialog: async () => ({ canceled: false, filePath: savePath }) },
}))
mock.module("@opencode/client", () => ({ OpenCode: { make: () => client } }))
const { setupAccountTransferDesktop } = await import("./account-transfer-desktop")
setupAccountTransferDesktop({
  serverEndpoints: { get: () => ({ url: serverURL }) },
  provide: (_contract: unknown, registered: unknown) => { handlers = registered },
} as unknown as Parameters<typeof setupAccountTransferDesktop>[0])

const caller = { window: 1, signal: new AbortController().signal }

test("new-file export leaves collisions alone and cleans its reservation on cancellation", async () => {
  const directory = await mkdtemp(join(tmpdir(), "codex-exclusive-export-"))
  const controller = new AbortController()
  let requests = 0
  const source = { rpc: () => ({ exportAccount: async () => {
    requests++
    controller.abort()
    return { bundle: "fixture" }
  } }) } as unknown as Parameters<typeof exportBackup>[0]
  try {
    const existing = join(directory, "keep.json")
    await writeFile(existing, "original")
    assert.equal(await exportBackup(source, "id", existing, "new", controller.signal), "exists")
    assert.equal(requests, 0)
    await assert.rejects(exportBackup(source, "id", join(directory, "new.json"), "new", controller.signal))
    assert.equal(requests, 1)
    assert.deepEqual(await readdir(directory), ["keep.json"])
    assert.equal(await readFile(existing, "utf8"), "original")
  } finally { await rm(directory, { recursive: true, force: true }) }
})
const backup = {
  label: "Renamed account", id: "source", integrationID: "openai", active: false,
  value: { type: "oauth", methodID: "chatgpt-browser", access: "test-access", refresh: "test-refresh", expires: 0 },
}

async function importEntry(entry: typeof backup) {
  const directory = await mkdtemp(join(tmpdir(), "codex-import-test-"))
  try {
    savePath = join(directory, "account.json")
    await writeFile(savePath, JSON.stringify([entry]))
    return await handlers.import({ serverID: "server" }, caller)
  } finally { await rm(directory, { recursive: true, force: true }) }
}

test("rejects multi-account, wrong integration and old encrypted backups", () => {
  for (const bundle of [JSON.stringify([backup, backup]), JSON.stringify([{ ...backup, integrationID: "other" }]), "CodexToolkit.1.old"]) {
    assert.throws(() => parseTransfer(bundle))
  }
})

test("repeat import applies the new name and selects the imported credential for chat", async () => {
  for (const reuse of [false, true]) {
    const rows = [{ id: "previous", label: "Old name" }]
    let active = "previous"
    const calls: string[] = []
    client = {
      rpc: () => ({
        accounts: async () => rows,
        restoreProfile: async () => { calls.push("restore"); return { restored: true } },
      }),
      credential: {
        create: async (input: any) => {
          assert.deepEqual(input.value, backup.value)
          calls.push("create")
          if (reuse) return rows[0]
          const row = { id: "new", label: input.label }
          rows.push(row)
          return row
        },
        update: async ({ credentialID, label }: any) => {
          calls.push("rename")
          rows.find(row => row.id === credentialID)!.label = label
        },
        activate: async ({ credentialID }: any) => { calls.push("activate"); active = credentialID },
      },
    }
    assert.equal(await importEntry(backup), "imported")
    assert.equal(active, reuse ? "previous" : "new")
    assert.equal(rows.find(row => row.id === active)?.label, backup.label)
    assert.deepEqual(calls, ["create", "rename", "activate"])
  }
})

test("export replaces the chosen backup after save-dialog confirmation", async () => {
  const directory = await mkdtemp(join(tmpdir(), "codex-export-test-"))
  try {
    savePath = join(directory, "backup.json")
    await writeFile(savePath, "old backup")
    serverURL = "https://remote.example.test"
    client = { rpc: () => ({ exportAccount: async () => {
      throw { type: "export_failed", message: "untrusted server detail", data: { reason: "credential" } }
    } }) }
    await assert.rejects(handlers.export({ serverID: "server", id: "source" }, caller),
      /Reconnect the account/)
    assert.equal(await readFile(savePath, "utf8"), "old backup")
    client = { rpc: () => ({ exportAccount: async () => ({ bundle: JSON.stringify([backup]) }) }) }
    assert.equal(await handlers.export({ serverID: "server", id: "source" }, caller), "exported")
    assert.equal(await readFile(savePath, "utf8"), JSON.stringify([backup]))
    assert.deepEqual(await readdir(directory), ["backup.json"])
    if (process.platform !== "win32") assert.equal((await stat(savePath)).mode & 0o777, 0o600)
  } finally {
    serverURL = "http://localhost:1234"
    await rm(directory, { recursive: true, force: true })
  }
})

test("older imports require an active destination and report the selection returned by the host", async () => {
  let selected = false
  let current: string | undefined
  let creates = 0
  let changedDuringCreate = false
  client = {
    rpc: () => ({
      accounts: async () => current ? [{ id: current, active: true }] : [],
      restoreProfile: async () => { throw new Error("Profile unavailable") },
    }),
    credential: {
      create: async ({ activate }: { activate: boolean }) => {
        creates++
        if (changedDuringCreate) current = undefined
        if (activate || !current) current = "imported"
        return { id: "imported", active: current === "imported" }
      },
      update: async () => {},
      activate: async () => { selected = true },
    },
  }
  const older = { ...backup, value: { ...backup.value, methodID: "chatgpt-token-sharing" } }
  await assert.rejects(importEntry(older), /Select a ChatGPT sign-in first/)
  assert.equal(creates, 0)
  current = "original"
  assert.equal(await importEntry(older), "relink")
  assert.equal(current, "original")
  changedDuringCreate = true
  assert.equal(await importEntry(older), "relinkActive")
  assert.equal(selected, false)
  client.credential.activate = async () => { throw new Error("Activation failed") }
  await assert.rejects(importEntry(backup), /could not be selected for chat/)
})
