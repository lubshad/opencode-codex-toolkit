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
    await Promise.all(["account.JSON", "other.txt"].map(name => writeFile(join(dir, name), "")))
    const steps = ["../", `${basename(dir)}/`, "account.JSON"]
    const ctx = { ui: { dialog: { select: async ({ options }: { options: { title: string; value: string }[] }) => {
      assert.ok(!options.some(o => o.title === "other.txt"))
      const step = steps.shift()
      return options.find(o => o.title === step)!.value
    } } } } as unknown as Plugin.Context
    assert.equal(await browseBackup(ctx, "import", new AbortController().signal, dir), join(dir, "account.JSON"))
  } finally { await rm(dir, { recursive: true, force: true }) }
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
