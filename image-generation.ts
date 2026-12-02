import { randomUUID } from "node:crypto"
import { mkdir, readFile, realpath, rename, rm, stat, writeFile } from "node:fs/promises"
import { homedir } from "node:os"
import { basename, dirname, extname, join, relative, resolve, sep } from "node:path"
import type { Plugin } from "@opencode/plugin"
import { withProfile } from "./codex-quota"

const toolName = "generate_image"
const outputRoot = join(homedir(), ".local/share/opencode/disk-tmp/opencode/images")
const maxReferenceBytes = 20 * 1024 * 1024
type ImageRequest = { prompt: string; images?: string[]; path?: string; model?: string }
type Authorize = (action: string, resource: string) => Promise<void>

function format(bytes: Buffer) {
  if (bytes.subarray(0, 8).equals(Buffer.from("89504e470d0a1a0a", "hex"))) return "png"
  if (bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff) return "jpeg"
  if (bytes.toString("ascii", 0, 4) === "RIFF" && bytes.toString("ascii", 8, 12) === "WEBP") return "webp"
  if (["GIF87a", "GIF89a"].includes(bytes.toString("ascii", 0, 6))) return "gif"
  throw new Error("Expected a PNG, JPEG, WebP or GIF image.")
}

function outside(root: string, path: string) {
  const part = relative(root, path)
  return part === ".." || part.startsWith(`..${sep}`)
}

async function canonical(path: string): Promise<string> {
  try {
    return await realpath(path)
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT" || dirname(path) === path) throw error
    return join(await canonical(dirname(path)), basename(path))
  }
}

async function reference(source: string, cwd: string, authorize: Authorize, signal: AbortSignal) {
  let bytes: Buffer
  if (/^https?:\/\//i.test(source)) {
    let url = new URL(source)
    for (let redirects = 0; ; redirects++) {
      if (!["https:", "http:"].includes(url.protocol) || redirects > 5) throw new Error("Invalid image redirect")
      await authorize("webfetch", url.href)
      const response = await fetch(url, { redirect: "manual", signal: AbortSignal.any([signal, AbortSignal.timeout(30_000)]) })
      if (response.status >= 300 && response.status < 400 && response.headers.has("location")) {
        await response.body?.cancel()
        url = new URL(response.headers.get("location")!, url)
        continue
      }
      if (!response.ok || !response.body) {
        await response.body?.cancel()
        throw new Error(`Could not fetch reference image (HTTP ${response.status})`)
      }
      const parts: Buffer[] = []
      let size = 0
      for await (const chunk of response.body) {
        size += chunk.byteLength
        if (size > maxReferenceBytes) throw new Error("Reference image exceeds 20 MiB")
        parts.push(Buffer.from(chunk))
      }
      bytes = Buffer.concat(parts, size)
      break
    }
  } else {
    const path = await realpath(resolve(cwd, source))
    if (outside(cwd, path)) await authorize("external_directory", path)
    await authorize("read", path)
    const info = await stat(path)
    if (!info.isFile() || info.size > maxReferenceBytes) throw new Error("Reference must be an image file of at most 20 MiB")
    bytes = await readFile(path, { signal })
  }
  return { type: "image", url: `data:image/${format(bytes)};base64,${bytes.toString("base64")}` }
}

async function generate(id: string, identity: string, prompt: string, references: { type: string; url: string }[],
  cwd: string, signal: AbortSignal) {
  return withProfile(id, 30 * 60_000, async server => {
    const { account, workspaceRouting } = await server.call("account/read", {})
    if (account?.type !== "chatgpt") throw new Error("Reconnect the Codex profile in the quota badge.")
    const usage = await server.call("account/rateLimits/read", {})
    const linked = JSON.stringify([account.email?.toLowerCase(), workspaceRouting?.chatgptAccountId || usage.accountId || account.workspaceName || ""])
    if (linked !== identity) throw new Error("The Codex profile changed. Confirm its identity in the quota badge.")
    const limits = usage.rateLimitsByLimitId?.codex ?? usage.rateLimits
    if (!limits || usage.ordinaryUsageAllowed === false || limits.spendControlReached ||
      ![limits.primary, limits.secondary].some(w => Number.isFinite(w?.usedPercent)) ||
      [limits.primary, limits.secondary].some(w => w?.usedPercent >= 100)) {
      throw new Error("Included Codex usage is exhausted or could not be verified.")
    }
    if (limits.credits?.hasCredits !== false || limits.credits?.unlimited !== false) {
      throw new Error("Cannot exclude credit spending on this profile. Image generation was not started.")
    }
    const { thread } = await server.call("thread/start", {
      cwd, modelProvider: "openai", ephemeral: true, sandbox: "read-only", approvalPolicy: "never",
      config: { "features.image_generation": true, "features.shell_tool": false, "features.unified_exec": false,
        "features.multi_agent": false, "features.apps": false, mcp_servers: {}, web_search: "disabled" },
      developerInstructions: "Use only the native image generation tool. Generate or edit exactly one image from the user's description and references. Do not run commands, inspect files, or create a substitute.",
    })
    const { turn } = await server.call("turn/start", { threadId: thread.id,
      input: [{ type: "text", text: prompt }, ...references] })
    let image: Buffer | undefined
    let failure: string | undefined
    for (;;) {
      const { method, params } = await server.nextEvent()
      if (params?.threadId !== thread.id) continue
      if (method === "item/completed" && params.turnId === turn.id && params.item?.type === "imageGeneration") {
        const item = params.item
        if (item.failure || item.status === "failed") failure = item.failure?.type ?? "Image generation failed"
        else if (item.result) image = Buffer.from(item.result, "base64")
        else if (item.savedPath) {
          const path = await realpath(item.savedPath)
          if (outside(join(server.home, "generated_images"), path) && outside(cwd, path)) throw new Error("Unexpected Codex image location")
          image = await readFile(path)
        }
      }
      if (method === "turn/completed" && params.turn.id === turn.id) {
        if (params.turn.status !== "completed" || failure || !image) {
          throw new Error(failure ?? params.turn.error?.message ?? "Codex did not return an image. Check image access for this plan.")
        }
        return image
      }
    }
  }, signal)
}

export async function setupImageGeneration(ctx: Plugin.Context) {
  const shutdown = new AbortController()
  await ctx.tool.transform(editor => {
    // add replaces an existing same-name tool and also works when no image model is registered.
    editor.add({
      name: toolName, options: { codemode: true },
      description: "Generate or edit one image using the active account's linked Codex profile. Only use when the user requests an image. Starts a background job; the session receives the saved path or error. Do not poll or repeat the request.",
      input: { type: "object", required: ["prompt"], additionalProperties: false, properties: {
        prompt: { type: "string", minLength: 1 }, images: { type: "array", minItems: 1, maxItems: 8, items: { type: "string", minLength: 1 } },
        path: { type: "string", minLength: 1, description: "Optional output path, relative to the session or absolute. Extension follows image format." },
        model: { type: "string", description: "Omit. The linked Codex profile selects its native image model." },
      } },
      output: { type: "string" },
      execute: async (input, context) => {
        const request = input as ImageRequest
        if (request.model) throw new Error("An explicit image model is not supported by linked-profile generation. Omit model to use Codex.")
        const active = await ctx.integration.connection.active("openai")
        if (active?.type !== "credential" || active.method !== "oauth") throw new Error("Select a saved OpenAI sign-in first.")
        const identity = await ctx.storage.get(`profile/${active.id}`)
        if (typeof identity !== "string" || identity === "pending") throw new Error(`Connect and confirm the Codex profile for ${active.label} in the quota badge.`)
        const authorize: Authorize = (action, resource) => ctx.permission.assert({
          sessionID: context.sessionID, agent: context.agent, action, resources: [resource], save: [resource],
          source: { type: "tool", messageID: context.messageID, id: context.id },
        })
        await authorize(toolName, `codex/${active.label}`)
        const session = await ctx.session.get({ sessionID: context.sessionID })
        const cwd = await realpath(session.location.directory)
        const references = []
        for (const source of request.images ?? []) references.push(await reference(source, cwd, authorize, context.signal))
        const job = `image_${randomUUID()}`
        const work = join(outputRoot, context.sessionID, job)
        const target = request.path ? resolve(cwd, request.path) : join(work, "image")
        const parent = await canonical(dirname(target))
        if (request.path) {
          if (outside(cwd, parent)) await authorize("external_directory", parent)
          await authorize("edit", join(parent, basename(target)))
        }
        await mkdir(work, { recursive: true, mode: 0o700 })
        const run = async () => {
          const bytes = await generate(active.id, identity, request.prompt, references, work, shutdown.signal)
          const kind = format(bytes)
          const file = join(parent, `${basename(target, extname(target))}.${kind === "jpeg" ? "jpg" : kind}`)
          if (request.path && file !== join(parent, basename(target))) await authorize("edit", file)
          await mkdir(parent, { recursive: true })
          const temp = join(parent, `.${job}.tmp`)
          try {
            await writeFile(temp, bytes, { flag: "wx", mode: 0o600 })
            await rename(temp, file)
          } finally { await rm(temp, { force: true }) }
          return `Saved image: ${file}`
        }
        void run().catch(error => `Image generation failed: ${error.message}`).then(text =>
          ctx.session.synthetic({ sessionID: context.sessionID, description: "Image generation",
            text: `${active.label}: ${text}`, metadata: { source: toolName, jobID: job } })
        ).catch(error => console.error(`Could not deliver image job ${job}: ${error.message}`))
        return { output: `Image job ${job} started with ${active.label}. The session will be notified when it finishes. Do not poll or retry.` }
      },
    })
  })
  return () => shutdown.abort()
}
