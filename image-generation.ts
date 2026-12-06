import { randomUUID } from "node:crypto"
import { mkdir, readFile, realpath, rename, rm, stat, writeFile } from "node:fs/promises"
import { homedir } from "node:os"
import { basename, dirname, extname, join, relative, resolve, sep } from "node:path"
import type { Plugin } from "@opencode/plugin"
import { generateImage, legacyLogin } from "./legacy-codex"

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

export async function setupImageGeneration(ctx: Plugin.Context) {
  const shutdown = new AbortController()
  await ctx.tool.transform(editor => {
    const alias = "experimental_image_generate"
    const names = editor.get(alias) ? [toolName, alias] : [toolName]
    for (const name of names) editor.add({
      name, options: { codemode: false },
      description: "Generate or edit one image when the user requests it, using only the active Codex browser sign-in. Wait for the background job result; do not poll or repeat.",
      input: { type: "object", required: ["prompt"], additionalProperties: false, properties: {
        prompt: { type: "string", minLength: 1 }, images: { type: "array", minItems: 1, maxItems: 8, items: { type: "string", minLength: 1 } },
        path: { type: "string", minLength: 1, description: "Optional output path, relative to the session or absolute. Saved with a .png extension." },
        model: { type: "string", description: "Omit. Codex uses gpt-image-2." },
      } },
      output: { type: "string" },
      execute: async (input, context) => {
        const active = await ctx.integration.connection.active("openai")
        const login = active?.type === "credential" && active.method === "oauth"
          ? legacyLogin(await ctx.integration.connection.resolve(active))
          : undefined
        if (!active || !login) {
          throw new Error("Select a Codex browser (legacy) sign-in in Codex Usage. No image request was sent.")
        }
        const request = input as ImageRequest
        if (request.model) throw new Error("An explicit image model is not supported by Codex browser generation. Omit model to use Codex.")
        const authorize: Authorize = (action, resource) => ctx.permission.assert({
          sessionID: context.sessionID, agent: context.agent, action, resources: [resource], save: [resource],
          source: { type: "tool", messageID: context.messageID, id: context.id },
        })
        await authorize(toolName, `codex/${active.label}`)
        const session = await ctx.session.get({ sessionID: context.sessionID })
        const cwd = await realpath(session.location.directory)
        // The invocation owns preparation. Once acknowledged, the job outlives
        // the invocation; only plugin shutdown cancels the background work.
        const preparing = AbortSignal.any([context.signal, shutdown.signal])
        preparing.throwIfAborted()
        const references: Awaited<ReturnType<typeof reference>>[] = []
        for (const source of request.images ?? []) references.push(await reference(source, cwd, authorize, preparing))
        const job = `image_${randomUUID()}`
        const work = join(outputRoot, context.sessionID, job)
        const target = request.path ? resolve(cwd, request.path) : join(work, "image")
        const parent = await canonical(dirname(target))
        const file = join(parent, `${basename(target, extname(target))}.png`)
        if (request.path) {
          if (outside(cwd, parent)) await authorize("external_directory", parent)
          await authorize("edit", file)
        }
        preparing.throwIfAborted()
        const run = async () => {
          const bytes = await generateImage(login, request.prompt, references, shutdown.signal)
          shutdown.signal.throwIfAborted()
          if (format(bytes) !== "png") throw new Error("Codex did not return the requested PNG. No image was saved.")
          await mkdir(parent, { recursive: true, ...(request.path ? {} : { mode: 0o700 }) })
          const temp = join(parent, `.${job}.tmp`)
          try {
            await writeFile(temp, bytes, { flag: "wx", mode: 0o600, signal: shutdown.signal })
            shutdown.signal.throwIfAborted()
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
