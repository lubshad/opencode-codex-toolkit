import { createHash } from "node:crypto"
import { readdir, rm } from "node:fs/promises"
import { homedir } from "node:os"
import { join } from "node:path"
import type { Plugin } from "@opencode/plugin"

export const profilesDirectory = join(process.env.HOME || homedir(), ".local/share/opencode-codex-toolkit/profiles")
export const profileName = (id: string) => createHash("sha256").update(id).digest("hex")

// Stop any Codex processes using a removed account, including pending sign-ins.
export const profileUsers = new Map<string, Set<AbortController>>()

export function watchProfileRemoval(ctx: Plugin.Context) {
  const shutdown = new AbortController()

  async function reconcile() {
    try {
      const folders = await readdir(profilesDirectory, { withFileTypes: true }).catch(error => {
        if (error.code === "ENOENT") return []
        throw error
      })
      const keys: string[] = []
      for (const prefix of ["profile/", "quota/"]) {
        let after: string | undefined
        do {
          const page = await ctx.storage.scan({ prefix, after, limit: 100 })
          keys.push(...page.entries.map(entry => entry.key))
          after = page.next
        } while (after)
      }
      // Read the account list last so a concurrently added account isn't mistaken for an orphan.
      const integration = await ctx.integration.get({ integrationID: "openai" })
      const ids = new Set(integration.data.connections.flatMap(c => c.type === "credential" ? [c.id] : []))
      const keep = new Set(Array.from(ids, profileName))
      for (const folder of folders) {
        if (shutdown.signal.aborted) return
        if (!folder.isDirectory() || !/^[a-f0-9]{64}$/.test(folder.name) || keep.has(folder.name)) continue
        for (const user of profileUsers.get(folder.name) ?? []) user.abort()
        await rm(join(profilesDirectory, folder.name), { recursive: true, force: true, maxRetries: 3 })
      }
      for (const key of keys) {
        if (shutdown.signal.aborted) return
        if (!ids.has(key.slice(key.indexOf("/") + 1))) await ctx.storage.remove(key)
      }
    } catch (error) {
      if (!shutdown.signal.aborted) console.error("Codex profile cleanup failed:", error)
    }
  }

  void (async () => {
    for await (const event of ctx.event.subscribe({ types: ["credential.updated"], signal: shutdown.signal })) {
      if (event.data.integrationID === "openai") await reconcile()
    }
  })().catch(error => {
    if (!shutdown.signal.aborted) console.error("Codex credential event subscription failed:", error)
  })
  void reconcile()
  return () => shutdown.abort()
}
