import type { Plugin } from "@opencode/plugin"
import { accountBackupEntry, transferLimit } from "../accounts/transfer"
import { legacyLogin, redeemCredit, savedLogin } from "../auth/legacy-codex"
import { accountReadings } from "../accounts/readings"
import { quotaRpc, type MatchPlan, type MatchRequest, type QuotaAccount, type ReconnectPlan, type ReconnectRequest } from "./rpc"
import { tokenHistory } from "../usage/history"
import { exportErrors } from "../accounts/export-errors"

function verifiedMatch(old: QuotaAccount, next: QuotaAccount) {
  if (!old.identity || next.state !== "ready" || next.identity !== old.identity) return false
  const [email, workspace] = JSON.parse(old.identity)
  return !!email && !!workspace
}

export function matchSignIn(rows: QuotaAccount[], request: MatchRequest, expiry: Map<string, number>): MatchPlan {
  const candidates = rows.filter(row => "newID" in request ? row.id === request.newID : row.label === request.attemptLabel)
  if (candidates.length !== 1) throw new Error("Cannot identify new credential.")
  const next = candidates[0]
  const plan = { newID: next.id, label: next.email || "Codex (browser)" }
  const matches = rows.filter(row => row.id !== next.id && verifiedMatch(row, next))
  const old = matches.length === 1 ? matches[0] : undefined
  if ("sourceID" in request) {
    // An ID collision alone never authorizes replacement. Keep the working sign-in on a stale backup.
    const collision = rows.find(row => row.id !== next.id && row.id === request.sourceID)
    if ((collision && collision !== old) || matches.length > 1 ||
        (old?.state === "ready" && (expiry.get(old.id) ?? Infinity) >= (expiry.get(next.id) ?? 0)))
      return { ...plan, skip: true }
  }
  if (!old) return plan
  return { newID: next.id, oldID: old.id, label: old.label, activate: old.active }
}

export function reconnectPlan(rows: QuotaAccount[], { id, identity, attemptLabel }: ReconnectRequest): ReconnectPlan {
  const old = rows.find(row => row.id === id)
  const candidates = rows.filter(row => row.label === attemptLabel && row.id !== id)
  if (candidates.length !== 1) throw new Error("Cannot identify new credential.")
  const next = candidates[0]
  // The client's snapshot only guards against a changed selection. Both identities come from the server.
  if (old && old.identity === identity && verifiedMatch(old, next))
    return { newID: next.id, label: old.label, replace: true, activate: old.active }
  return { newID: next.id, label: next.email || "Codex (browser)", replace: false, activate: false }
}

export async function setupQuotaStatus(ctx: Plugin.Context, readings = accountReadings(ctx.storage)) {
  // Keep verified identity separate from legacy profile links, which own on-disk directories.
  async function remembered(id: string, email?: string, workspace?: string) {
    try {
      const saved = await ctx.storage.get(`identity/${id}`) ?? await ctx.storage.get(`profile/${id}`)
      if (typeof saved !== "string") return ""
      const [previousEmail, previousWorkspace] = JSON.parse(saved)
      if (typeof previousEmail === "string" && previousEmail && typeof previousWorkspace === "string" && previousWorkspace &&
          (!email || previousEmail === email) && (!workspace || previousWorkspace === workspace))
        return JSON.stringify([previousEmail, previousWorkspace])
    } catch { /* Missing or invalid storage cannot establish identity. */ }
    return ""
  }

  async function accounts(activeOnly = false, includeCreditExpiry = false, expiry?: Map<string, number>,
    mode: "menu" | "manual" | "background" | "cached" = "menu") {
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
      if (!value || value.type !== "oauth") return { ...row, identity: await remembered(account.id),
        state: "unavailable", description: "Could not read sign-in. Retry or reconnect." }
      expiry?.set(account.id, value.expires)
      row.exportable = !!accountBackupEntry(row, value)
      const emailHint = typeof value.metadata?.email === "string" ? value.metadata.email.toLowerCase() : ""
      const workspaceHint = typeof value.metadata?.accountID === "string" ? value.metadata.accountID : ""
      if (!login) {
        const identity = await remembered(account.id, emailHint, workspaceHint) || (emailHint ? JSON.stringify([emailHint, ""]) : "")
        return { ...row, identity, description: "Reconnect with Codex browser (legacy)." }
      }
      if (readings.rejectedLogin(account.id, login.access)) {
        return { ...row, identity: await remembered(account.id, emailHint, workspaceHint),
          description: "ChatGPT rejected this sign-in. Reconnect to use this account." }
      }
      try {
        const { identity, accountID, email, plan, windows, resetCredits, observed, creditExpiry } =
          await readings.read(account.id, login, includeCreditExpiry && mode !== "cached",
            mode === "manual" || mode === "cached" ? mode : mode === "background" && !row.active ? "inactive" : "active")
        try {
          const key = `identity/${account.id}`
          if (await ctx.storage.get(key) !== identity) await ctx.storage.set(key, identity)
        } catch { /* Storage failure must not hide a live quota reading. */ }
        const workspaceName = plan === "team" || plan === "business"
          ? await readings.workspaceName(account.id, { ...login, accountID }, mode === "cached") : undefined
        const summary = [email, workspaceName ?? plan].filter(Boolean).join(" · ")
        const description = `${summary} · ${accountID}`
        return { ...row, identity, description, summary, email, ...(plan ? { plan } : {}),
          ...(workspaceName ? { workspaceName } : {}),
          windows, resetCredits, creditExpiry, observed, state: "ready",
          ...(mode === "cached" && readings.due(account.id, row.active) ? { stale: true } : {}) }
      } catch {
        const observed = readings.lastChecked(account.id)
        return { ...row, identity: await remembered(account.id, emailHint, workspaceHint),
          ...(observed == null ? {} : { observed }), state: "unavailable",
          description: mode === "cached" && observed == null ? "No recent quota reading. Refresh to check." : "Quota refresh failed. Retry or reconnect." }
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

  const registration = await ctx.rpc.register(quotaRpc, {
    history: () => tokenHistory(ctx, readings.history),
    accounts: () => accounts(),
    status: async input => {
      const { activeOnly, includeCreditExpiry, manual, background, cached } = input as {
        activeOnly?: boolean; includeCreditExpiry?: boolean; manual?: boolean; background?: boolean; cached?: boolean
      }
      const rows = await accounts(activeOnly, includeCreditExpiry, undefined,
        manual ? "manual" : cached ? "cached" : background ? "background" : "menu")
      // Return a duration so remote clients never need a synchronized clock.
      const refreshAfterMs = Math.min(60_000, ...rows.map(row =>
        readings.refreshAfterMs(row.id, row.active ? "active" : "inactive")))
      return { codexAvailable: true, accounts: rows, refreshAfterMs }
    },
    matchSignIn: async input => {
      const expiry = new Map<string, number>()
      return matchSignIn(await accounts(false, false, expiry), input as MatchRequest, expiry)
    },
    reconnectPlan: async input => reconnectPlan(await accounts(), input as ReconnectRequest),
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

  // Combine replies from a batch into a single location-scoped invalidation.
  let notice: ReturnType<typeof setTimeout> | undefined
  readings.onChange(() => {
    if (notice || !registration?.events) return
    notice = setTimeout(() => {
      notice = undefined
      void registration.events.emit("updated", {}).catch(() => {})
    }, 250)
  })
  return () => {
    readings.onChange(() => {})
    if (notice) clearTimeout(notice)
  }
}
