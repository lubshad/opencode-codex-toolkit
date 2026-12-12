import type { Plugin } from "@opencode/plugin"
import { accountBackupEntry, transferLimit } from "./account-transfer"
import { legacyLogin, redeemCredit, savedLogin } from "./legacy-codex"
import { accountReadings } from "./account-readings"
import { quotaRpc, type QuotaAccount } from "./quota-rpc"
import { exportErrors } from "./export-errors"

export async function setupQuotaStatus(ctx: Plugin.Context, readings = accountReadings(ctx.storage)) {
  async function accounts(activeOnly = false, includeCreditExpiry = false) {
    const [integration, active] = await Promise.all([ctx.integration.get({ integrationID: "openai" }), ctx.integration.connection.active("openai")])
    const activeID = active?.type === "credential" ? active.id : undefined
    const available = integration.data.connections.flatMap(account =>
      account.type === "credential" && account.method === "oauth" ? [account] : [])
    const selected = activeOnly ? available.filter(account => account.id === activeID) : available
    const rows = await Promise.all(selected.map(async (account): Promise<QuotaAccount> => {
      const row = { label: account.label, id: account.id, active: account.id === activeID,
        state: "reconnect", identity: "", description: "", windows: [], resetCredits: null, exportable: false }
      const value = await ctx.integration.connection.resolve(account).catch(() => undefined)
      const login = legacyLogin(value)
      if (!value || value.type !== "oauth") return { ...row, state: "unavailable", description: "Could not read sign-in. Retry or reconnect." }
      row.exportable = !!accountBackupEntry(row, value)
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
        const { identity, accountID, email, plan, windows, resetCredits, observed, creditExpiry } =
          await readings.read(account.id, login, includeCreditExpiry)
        const workspaceName = plan === "team" || plan === "business"
          ? await readings.workspaceName(account.id, { ...login, accountID }) : undefined
        const summary = [email, workspaceName ?? plan].filter(Boolean).join(" · ")
        const description = `${summary} · ${accountID}`
        return { ...row, identity, description, summary, email, ...(plan ? { plan } : {}),
          ...(workspaceName ? { workspaceName } : {}),
          windows, resetCredits, creditExpiry, observed, state: "ready" }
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

  async function exportBundle(ids: string[]) {
    const [integration, active] = await Promise.all([
      ctx.integration.get({ integrationID: "openai" }), ctx.integration.connection.active("openai"),
    ])
    const entries = await Promise.all(ids.map(async id => {
      const account = integration.data.connections.find(c => c.type === "credential" && c.id === id)
      if (account?.type !== "credential") throw new Error(exportErrors.credential)
      const value = await ctx.integration.connection.resolve(account)
      const entry = accountBackupEntry({ id, label: account.label, active: active?.type === "credential" && active.id === id }, value)
      if (!entry) throw new Error(exportErrors.credential)
      return entry
    }))
    return JSON.stringify(entries, null, 2) + "\n"
  }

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
      const outcome = await readings.redeem(id, async () => redeemCredit(await savedLogin(ctx, id), identity, idempotencyKey))
      return { outcome }
    },
    exportAccount: async (input, context) => {
      const { id } = input as { id: string }
      try {
        return { bundle: await exportBundle([id]) }
      } catch {
        return context.error("export_failed", exportErrors.credential, { reason: "credential" })
      }
    },
    exportAccounts: async (input, context) => {
      const { ids } = input as { ids: string[] }
      const bundle = await exportBundle(ids).catch(() => undefined)
      if (!bundle) return context.error("export_failed", exportErrors.credential, { reason: "credential" })
      if (Buffer.byteLength(bundle) > transferLimit)
        return context.error("export_failed", exportErrors.size, { reason: "size" })
      return { bundle }
    },
  })
}
