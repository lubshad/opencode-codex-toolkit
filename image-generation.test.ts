import assert from "node:assert/strict"
import { test } from "node:test"
import type { Plugin } from "@opencode/plugin"
import { setupImageGeneration } from "./image-generation.ts"

test("registered image routes use only the Codex handler, including an existing experimental alias", async () => {
  const primary = "generate_image"
  const alias = "experimental_image_generate"
  for (const hasAlias of [false, true]) {
    let billed = 0
    let signedIn = false
    const tools = new Map<string, { execute(input: object, context: object): Promise<unknown> }>()
    const original = { execute: async () => { billed++ } }
    tools.set(primary, original)
    if (hasAlias) tools.set(alias, original)
    const editor = {
      get: (id: string) => tools.get(id),
      add: (tool: typeof original & { name: string }) => tools.set(tool.name, tool),
    }
    const stop = await setupImageGeneration({
      tool: { transform: (apply: (value: typeof editor) => void) => apply(editor) },
      integration: { connection: {
        active: async () => ({ type: "credential", method: "oauth", label: "fixture" }),
        resolve: async () => ({ type: "oauth", methodID: signedIn ? "chatgpt-browser" : "other", access: "fixture" }),
      } },
      permission: { assert: async ({ action, resources }: { action: string; resources: string[] }) => {
        assert.equal(action, primary)
        assert.deepEqual(resources, ["codex/fixture"])
        throw new Error("stopped at Codex permission check")
      } },
    } as unknown as Plugin.Context)
    try {
      assert.equal(tools.has(alias), hasAlias)
      for (const tool of tools.values()) {
        signedIn = false
        await assert.rejects(tool.execute({ prompt: "test" }, {}), /No image request was sent/)
        signedIn = true
        await assert.rejects(tool.execute({ prompt: "test" }, {}), /stopped at Codex permission check/)
      }
      assert.equal(billed, 0)
    } finally { stop() }
  }
})
