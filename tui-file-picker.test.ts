import assert from "node:assert/strict"
import { test } from "node:test"
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises"
import { homedir, tmpdir } from "node:os"
import { basename, join } from "node:path"
import type { Plugin } from "@opencode/plugin/tui"
import { browseBackup } from "./tui-file-picker"
import { accountActions } from "./tui-actions"
import type { QuotaAccount } from "./quota-rpc"

test("import picker browses up and down and only offers JSON files", async () => {
  const dir = await mkdtemp(join(tmpdir(), "codex-picker-"))
  try {
    await Promise.all(["account.JSON", "second.json", "other.txt"].map(name => writeFile(join(dir, name), "")))
    const steps = ["../", `${basename(dir)}/`, "account.JSON"]
    const ctx = { ui: { dialog: { select: async ({ options }: { options: { title: string; value: string }[] }) => {
      assert.ok(!options.some(o => o.title === "other.txt" || o.title.startsWith("Import selected files")))
      const step = steps.shift()
      return options.find(o => o.title === step)!.value
    } } } } as unknown as Plugin.Context
    assert.equal(await browseBackup(ctx, "import", new AbortController().signal, dir), join(dir, "account.JSON"))
  } finally { await rm(dir, { recursive: true, force: true }) }
})

test("TUI imports one backup only after the filename is confirmed", async () => {
  const directory = await mkdtemp(join(homedir(), ".codex-import-test-"))
  try {
    await writeFile(join(directory, "backup.json"), JSON.stringify([{
      id: "work", integrationID: "openai", label: "Work", active: true,
      value: { type: "oauth", methodID: "chatgpt-browser", access: "fixture", refresh: "fixture", expires: 1 },
    }]))
    for (const confirmed of [false, true]) {
      const steps = [`${basename(directory)}/`, "backup.json"]
      const saved: string[] = []
      const ctx = { client: {
        rpc: () => ({ accounts: async () => [] }),
        credential: {
          create: async ({ id }: { id: string }) => { saved.push(id); return { id } },
          update: async () => {},
          activate: async () => {},
        },
      }, ui: { dialog: {
        select: async ({ options }: { options: { title: string; value: string }[] }) => {
          const step = steps.shift()
          return options.find(option => option.title === step)!.value
        },
        confirm: async ({ title }: { title: string }) => {
          assert.equal(title, "Import backup.json?")
          assert.deepEqual(saved, [])
          return confirmed
        },
      } } } as unknown as Plugin.Context
      const outcome = await accountActions(ctx, new AbortController().signal)("Import accounts")
      assert.deepEqual(saved, confirmed ? ["work"] : [])
      assert.equal(outcome && typeof outcome !== "string" && outcome.saved, confirmed ? 1 : undefined)
    }
  } finally { await rm(directory, { recursive: true, force: true }) }
})

test("TUI bulk export starts with all eligible accounts checked and saves only the selected IDs", async () => {
  const directory = await mkdtemp(join(homedir(), ".codex-batch-test-"))
  try {
    const steps = ["[x] Work", "Export selected accounts (1)", `${basename(directory)}/`, "Save here"]
    const ctx = { client: { rpc: () => ({ exportAccounts: async ({ ids }: { ids: string[] }) => {
      assert.deepEqual(ids, ["older"])
      return { bundle: "selected fixture" }
    } }) }, ui: { dialog: {
      select: async ({ options }: { options: { title: string; value: string }[] }) => {
        assert.ok(!options.some(option => option.title.includes("Ineligible")))
        const step = steps.shift()
        return options.find(option => option.title === step)!.value
      },
      prompt: async ({ value }: { value: string }) => value,
    } } } as unknown as Plugin.Context
    const rows = [
      { id: "work", label: "Work", exportable: true },
      { id: "older", label: "Older", exportable: true, state: "reconnect" },
      { id: "invalid", label: "Ineligible", exportable: false },
    ] as QuotaAccount[]
    await accountActions(ctx, new AbortController().signal)("Export all", undefined, rows)
    assert.equal(await readFile(join(directory, "openai-accounts.json"), "utf8"), "selected fixture")
  } finally { await rm(directory, { recursive: true, force: true }) }
})

test("export keeps existing file intact and lets the user rename in the chosen folder", async () => {
  const dir = await mkdtemp(join(homedir(), ".codex-picker-test-"))
  try {
    const existing = join(dir, "openai-account.json")
    await writeFile(existing, "original")
    const rows = [`${basename(dir)}/`, "Save here"]
    const names = ["openai-account.json", "new.json"]
    const ctx = { client: { rpc: () => ({ exportAccount: async () => ({ bundle: "fixture" }) }) }, ui: { dialog: {
      select: async ({ options }: { options: { title: string; value: string }[] }) => {
        const row = rows.shift()
        return options.find(o => o.title === row)!.value
      },
      prompt: async ({ value, description }: { value: string; description: string }) => {
        assert.equal(value, "openai-account.json")
        if (names.length === 1) assert.match(description, /already exists/)
        return names.shift()
      },
    } } } as unknown as Plugin.Context
    await accountActions(ctx, new AbortController().signal)("Export account", { id: "test" } as QuotaAccount)
    assert.equal(await readFile(existing, "utf8"), "original")
    assert.equal(await readFile(join(dir, "new.json"), "utf8"), "fixture")
  } finally { await rm(dir, { recursive: true, force: true }) }
})
