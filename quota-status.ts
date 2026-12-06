import type { Plugin } from "@opencode/plugin"
import { transferEntry } from "./account-transfer"
import { legacyLogin, redeemCredit, savedLogin } from "./legacy-codex"
import { quotaReadings } from "./quota-readings"
import { creditExpiryCache } from "./credit-expiry-cache"
import { quotaRpc, type QuotaAccount } from "./quota-rpc"
import { exportErrors } from "./export-errors"

export async function setupQuotaStatus(ctx: Plugin.Context) {
  const readings = quotaReadings()
  const expiry = creditExpiryCache(ctx.storage)
  async function accounts(activeOnly = false, includeCreditExpiry = false) {
    const [integration, active] = await Promise.all([ctx.integration.get({ integrationID: "openai" }), ctx.integration.connection.active("openai")])
    const activeID = active?.type === "credential" ? active.id : undefined
    const available = integration.data.connections.flatMap(account =>
      account.type === "credential" && account.method === "oauth" ? [account] : [])
    const selected = activeOnly ? available.filter(account => account.id === activeID) : available
    const rows = await Promise.all(selected.map(async (account): Promise<QuotaAccount> => {
      const row = { label: account.label, id: account.id, active: account.id === activeID,
        state: "reconnect", identity: "", description: "", windows: [], resetCredits: null }
      const value = await ctx.integration.connection.resolve(account).catch(() => undefined)
      const login = legacyLogin(value)
      if (!value || value.type !== "oauth") return { ...row, state: "unavailable", description: "Could not read sign-in. Retry or reconnect." }
      if (!login) {
        // A previously confirmed profile identifies the workspace during migration.
        // It is never used for tokens, quota or images.
        const old = await ctx.storage.get(`profile/${account.id}`)
        const email = typeof value.metadata?.email === "string" ? value.metadata.email.toLowerCase() : ""
        let identity = email ? JSON.stringify([email, ""]) : ""
        if (typeof old === "string" && old.startsWith("[")) {
          try {
            const [previousEmail, workspace] = JSON.parse(old)
            if ((!email || previousEmail === email) && typeof previousEmail === "string" && typeof workspace === "string")
              identity = JSON.stringify([previousEmail, workspace])
          } catch { /* An invalid old profile link cannot establish workspace identity. */ }
        }
        return { ...row, identity, description: "Reconnect with Codex browser (legacy)." }
      }
      try {
        const usage = readings.read(account.id, login)
        const { identity, description, summary, windows, resetCredits, observed } = await usage
        const creditExpiry = await expiry.read(account.id, identity, resetCredits, includeCreditExpiry, login).catch(() => null)
        return { ...row, identity, description, summary, windows, resetCredits, creditExpiry, observed, state: "ready" }
      } catch {
        return { ...row, state: "unavailable", description: "Could not verify usage. Retry or reconnect." }
      }
    }))
    for (const old of rows) {
      if (old.state !== "reconnect" || !old.identity) continue
      const [email, workspace] = JSON.parse(old.identity)
      if (!email || !workspace) continue
      const matches = rows.filter(row => row.state === "ready" && row.identity === old.identity)
      if (matches.length === 1) old.replacementID = matches[0].id
    }
    return rows
  }
  const redeeming = new Set<string>()
  await ctx.rpc.register(quotaRpc, {
    accounts: () => accounts(),
    status: async input => {
      const { activeOnly, includeCreditExpiry } = input as { activeOnly?: boolean; includeCreditExpiry?: boolean }
      const rows = await accounts(activeOnly, includeCreditExpiry)
      const active = rows.find(row => row.active && row.state === "ready")
      // Send a duration, not a timestamp: remote client clocks can differ.
      const refreshAfterMs = readings.refreshAfterMs(active?.id)
      return { codexAvailable: true, accounts: rows, refreshAfterMs }
    },
    switchAccount: async input => {
      const { id } = input as { id: string }
      await savedLogin(ctx, id)
      await ctx.credential.activate({ credentialID: id })
      return {}
    },
    redeem: async input => {
      const { id, identity, idempotencyKey } = input as { id: string; identity: string; idempotencyKey: string }
      if (redeeming.has(id)) throw new Error("A reset is already in progress.")
      redeeming.add(id)
      try {
        const outcome = await redeemCredit(await savedLogin(ctx, id), identity, idempotencyKey)
        if (outcome === "reset" || outcome === "alreadyRedeemed") await ctx.storage.remove(`quota/${id}`)
        return { outcome }
      } finally {
        readings.invalidate(id)
        await expiry.clear(id).catch(() => {})
        redeeming.delete(id)
      }
    },
    exportAccount: async (input, context) => {
      const { id } = input as { id: string }
      const { data } = await ctx.integration.get({ integrationID: "openai" })
      const account = data.connections.find(c => c.type === "credential" && c.id === id)
      const value = account && await ctx.integration.connection.resolve(account)
      if (account?.type !== "credential") return context.error("export_failed", exportErrors.credential, { reason: "credential" })
      const active = await ctx.integration.connection.active("openai")
      try {
        const entry = transferEntry({ id, label: account.label, integrationID: "openai", value,
          active: active?.type === "credential" && active.id === id })
        return { bundle: JSON.stringify([entry], null, 2) + "\n" }
      } catch {
        return context.error("export_failed", exportErrors.credential, { reason: "credential" })
      }
    },
  })
  return readings.rotationWindows
}
