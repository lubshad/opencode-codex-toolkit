import assert from "node:assert/strict"
import { test } from "bun:test"
import { mkdtemp, readFile, readdir, rm, stat, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { parseTransfers } from "./account-transfer"
import { exportBackup, importBackups } from "./account-transfer-client"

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

async function importEntry(client: unknown, entry: typeof backup) {
  const directory = await mkdtemp(join(tmpdir(), "codex-import-test-"))
  try {
    const savePath = join(directory, "account.json")
    await writeFile(savePath, JSON.stringify([entry]))
    return await importBackups(client as Parameters<typeof importBackups>[0], [savePath], new AbortController().signal)
  } finally { await rm(directory, { recursive: true, force: true }) }
}

test("rejects wrong integration and old encrypted backups", () => {
  for (const bundle of [JSON.stringify([{ ...backup, integrationID: "other" }]), "CodexToolkit.1.old"]) {
    assert.throws(() => parseTransfers(bundle))
  }
})

test("import selects a new credential and preserves a credential reused by the host", async () => {
  for (const reuse of [false, true]) {
    const rows = [{ id: "previous", label: "Old name" }]
    let active = "previous"
    const calls: string[] = []
    const client = {
      rpc: () => ({
        matchSignIn: async ({ newID }: { newID: string }) => ({ newID, label: "Imported" }),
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
    if (reuse) {
      assert.deepEqual(await importEntry(client, backup), { saved: 0, skipped: 1, reconnect: 0, reconnectActive: false })
      assert.deepEqual(calls, ["create"])
      assert.equal(rows[0].label, "Old name")
      continue
    }
    assert.deepEqual(await importEntry(client, backup), { saved: 1, reconnect: 0, reconnectActive: false })
    assert.equal(active, "new")
    assert.equal(rows.find(row => row.id === active)?.label, backup.label)
    assert.deepEqual(calls, ["create", "rename", "activate"])
  }
})

test("older imports require an active destination and report the selection returned by the host", async () => {
  let selected = false
  let current: string | undefined
  let creates = 0
  let changedDuringCreate = false
  const client = {
    rpc: () => ({
      matchSignIn: async ({ newID }: { newID: string }) => ({ newID, label: "Imported" }),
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
  assert.deepEqual(await importEntry(client, older), { reason: "inactive", saved: 0, total: 1 })
  assert.equal(creates, 0)
  current = "original"
  assert.deepEqual(await importEntry(client, older), { saved: 1, reconnect: 1, reconnectActive: false })
  assert.equal(current, "original")
  changedDuringCreate = true
  assert.deepEqual(await importEntry(client, older), { saved: 1, reconnect: 1, reconnectActive: true })
  assert.equal(selected, false)
  current = "original"
  client.credential.activate = async () => { throw new Error("Activation failed") }
  assert.deepEqual(await importEntry(client, backup), { reason: "select", saved: 1, total: 1 })
})

test("replacement keeps the original on export failure and writes a private backup on success", async () => {
  const directory = await mkdtemp(join(tmpdir(), "codex-export-test-"))
  const path = join(directory, "backup.json")
  const signal = new AbortController().signal
  const save = (exportAccount: () => Promise<{ bundle: string }>) =>
    exportBackup({ rpc: () => ({ exportAccount }) } as unknown as Parameters<typeof exportBackup>[0],
      backup.id, path, "replace", signal)
  try {
    await writeFile(path, "old backup")
    await assert.rejects(save(async () => {
      throw { type: "export_failed", data: { reason: "credential" } }
    }), { reason: "credential" })
    assert.equal(await readFile(path, "utf8"), "old backup")
    const bundle = JSON.stringify([backup])
    assert.equal(await save(async () => ({ bundle })), "exported")
    assert.equal(await readFile(path, "utf8"), bundle)
    assert.deepEqual(await readdir(directory), ["backup.json"])
    if (process.platform !== "win32") assert.equal((await stat(path)).mode & 0o777, 0o600)
  } finally { await rm(directory, { recursive: true, force: true }) }
})

test("client exports the selected accounts and imports multiple files without switching accounts", async () => {
  const directory = await mkdtemp(join(tmpdir(), "codex-client-batch-"))
  try {
    const savePath = join(directory, "accounts.json")
    const other = { ...backup, id: "other" }
    const single = join(directory, "single.json")
    const created: string[] = []
    const signal = new AbortController().signal
    const client: any = {
      rpc: () => ({
        exportAccounts: async ({ ids }: { ids: string[] }) => {
          assert.deepEqual(ids, [backup.id, other.id])
          return { bundle: JSON.stringify([backup, other]) }
        },
        matchSignIn: async ({ newID }: { newID: string }) => ({ newID, label: "Imported" }),
        accounts: async () => [{ id: "destination", active: true }],
      }),
      credential: {
        create: async ({ id, activate }: { id: string; activate: boolean }) => {
          assert.equal(activate, false)
          created.push(id)
          return { id, active: false }
        },
        update: async () => {},
        activate: async () => { assert.fail("batch import must not activate an account") },
      },
    }
    assert.equal(await exportBackup(client, [backup.id, other.id], savePath, "new", signal), "exported")
    await writeFile(single, JSON.stringify([{ ...backup, id: "third" }]))
    const openPaths = [savePath, single]
    assert.deepEqual(await importBackups(client, openPaths, signal), { saved: 3, reconnect: 0, reconnectActive: false })
    assert.deepEqual(created, [backup.id, other.id, "third"])
    client.credential.update = async ({ credentialID }: { credentialID: string }) => {
      if (credentialID === other.id) throw new Error("untrusted server detail")
    }
    assert.deepEqual(await importBackups(client, openPaths, signal), { reason: "name", saved: 2, total: 3 })
    client.rpc = () => ({ exportAccounts: async () => {
      throw { type: "export_failed", data: { reason: "size" } }
    } })
    await assert.rejects(exportBackup(client, [backup.id, other.id], savePath, "replace", signal), { reason: "size" })
  } finally {
    await rm(directory, { recursive: true, force: true })
  }
})
