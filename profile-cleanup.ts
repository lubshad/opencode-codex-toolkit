import { createHash } from "node:crypto"
import { rm } from "node:fs/promises"
import { homedir } from "node:os"
import { join } from "node:path"
import type { Plugin } from "@opencode/plugin"

export const profilesDirectory = join(process.env.HOME || homedir(), ".local/share/opencode-codex-toolkit/profiles")
export const profileName = (id: string) => createHash("sha256").update(id).digest("hex")

export function watchProfileRemoval(ctx: Plugin.Context, directory = profilesDirectory) {
  const shutdown = new AbortController()

  async function reconcile() {
    try {
      const keys: string[] = []
      for (const prefix of ["profile/", "quota/", "credit-expiry/"]) {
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
      for (const key of keys) {
        if (shutdown.signal.aborted) return
        const id = key.slice(key.indexOf("/") + 1)
        if (ids.has(id)) continue
        // Only profile/ entries link this server's credential to a legacy directory.
        // Another server sharing HOME can have folders absent from our credential list.
        if (key.startsWith("profile/")) await rm(join(directory, profileName(id)), { recursive: true, force: true, maxRetries: 3 })
        await ctx.storage.remove(key)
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
