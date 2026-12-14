import assert from "node:assert/strict"
import { test } from "node:test"
import type { Plugin } from "@opencode/plugin"
import { setupImageGeneration } from "./image-generation.ts"
import { mkdtemp, readFile, readdir, rm } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"

test("image tool waits for the saved PNG and propagates errors, cancellation and shutdown", async ({ mock }) => {
  const directory = await mkdtemp(join(tmpdir(), "codex-image-job-"))
  const bytes = Buffer.from("89504e470d0a1a0a", "hex")
  try {
    for (const scenario of ["cancel", "deny", "finish", "wrong-format", "interrupt", "shutdown"]) {
      const started = Promise.withResolvers<void>()
      const reply = Promise.withResolvers<Response>()
      const invocation = new AbortController()
      let execute!: (input: object, context: object) => Promise<{ output: string }>
      const fetch = mock.method(globalThis, "fetch", async (url: string, init: RequestInit) => {
        if (url.endsWith("/usage")) return Response.json({ account_id: "acct", email: "user@example.test",
          rate_limit: { allowed: true, limit_reached: false, primary_window: { limit_window_seconds: 300, used_percent: 10 } },
          credits: { has_credits: false, unlimited: false } })
        init.signal!.addEventListener("abort", () => reply.reject(init.signal!.reason), { once: true })
        started.resolve()
        return reply.promise
      })
      const stop = await setupImageGeneration({
        tool: { transform: (apply: Function) => apply({ get: () => undefined, add: (tool: { execute: typeof execute }) => { execute = tool.execute } }) },
        integration: { connection: { active: () => ({ type: "credential", method: "oauth", label: "Work" }),
          resolve: () => ({ type: "oauth", access: "fixture", methodID: "chatgpt-browser" }) } },
        permission: { assert: ({ action, resources }: { action: string; resources: string[] }) => {
          if (action !== "edit") return
          assert.deepEqual(resources, [join(directory, `${scenario}.png`)])
          if (scenario === "deny") throw new Error("denied final path")
        } },
        session: { get: () => ({ location: { directory } }) },
      } as unknown as Plugin.Context)
      try {
        if (scenario === "cancel") invocation.abort()
        const result = execute({ prompt: "fixture", path: scenario }, { sessionID: "fixture", signal: invocation.signal })
        if (scenario === "cancel" || scenario === "deny") {
          await assert.rejects(result, scenario === "deny" ? /denied final path/ : /abort/i)
          assert.equal(fetch.mock.callCount(), 0)
          continue
        }
        const pending = result.then(() => "returned")
        assert.equal(await Promise.race([started.promise.then(() => "started"), pending]), "started")
        if (scenario === "interrupt" || scenario === "shutdown") {
          if (scenario === "interrupt") invocation.abort()
          else stop()
          await assert.rejects(result, /abort/i)
          continue
        }
        const image = scenario === "wrong-format" ? Buffer.from("GIF89a") : bytes
        reply.resolve(Response.json({ data: [{ b64_json: image.toString("base64") }] }))
        if (scenario === "wrong-format") await assert.rejects(result, /did not return the requested PNG/)
        else {
          const file = join(directory, "finish.png")
          assert.equal((await result).output, `Work: Saved image: ${file}`)
          assert.deepEqual(await readFile(file), bytes)
        }
      } finally { stop(); fetch.mock.restore() }
    }
    assert.deepEqual(await readdir(directory), ["finish.png"])
  } finally { await rm(directory, { recursive: true, force: true }) }
})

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
