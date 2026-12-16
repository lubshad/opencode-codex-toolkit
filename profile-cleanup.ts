import { createHash } from "node:crypto"
import { rm } from "node:fs/promises"
import { homedir } from "node:os"
import { join } from "node:path"
import type { Plugin } from "@opencode/plugin"
import { accountReadings } from "./account-readings"

export const profilesDirectory = join(process.env.HOME || homedir(), ".local/share/opencode-codex-toolkit/profiles")
export const profileName = (id: string) => createHash("sha256").update(id).digest("hex")

export function watchProfileRemoval(ctx: Plugin.Context, directory = profilesDirectory, readings = accountReadings(ctx.storage)) {
  const shutdown = new AbortController()

  async function reconcile() {
    try {
      const accounts = new Map<string, boolean>()
      for (const prefix of ["profile/", "identity/", "quota/", "warm/", "credit-expiry/", "history/"]) {
        let after: string | undefined
        do {
          const page = await ctx.storage.scan({ prefix, after, limit: 100 })
          for (const { key } of page.entries) {
            const id = key.slice(prefix.length)
            // profile/ is scanned first and is the only legacy directory link.
            if (!accounts.has(id)) accounts.set(id, prefix === "profile/")
          }
          after = page.next
        } while (after)
      }
      // Read the account list last so a concurrently added account isn't mistaken for an orphan.
      const integration = await ctx.integration.get({ integrationID: "openai" })
      const ids = new Set(integration.data.connections.flatMap(c => c.type === "credential" ? [c.id] : []))
      for (const [id, hasProfile] of accounts) {
        if (shutdown.signal.aborted) return
        if (ids.has(id)) continue
        // Only profile/ entries link this server's credential to a legacy directory.
        // Another server sharing HOME can have folders absent from our credential list.
        if (hasProfile) await rm(join(directory, profileName(id)), { recursive: true, force: true, maxRetries: 3 })
        await ctx.storage.remove(`identity/${id}`)
        await readings.remove(id)
        if (hasProfile) await ctx.storage.remove(`profile/${id}`)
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
