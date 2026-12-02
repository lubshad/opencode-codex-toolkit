import type { Plugin } from "@opencode/plugin"
import { consumeResetCredit, loginProfile, readProfile, type DevicePrompt } from "./codex-quota"
import { quotaRpc, type QuotaAccount } from "./quota-rpc"

const attempts = new Map<string, Promise<DevicePrompt>>()
const loginErrors = new Set<string>()
const redeeming = new Set<string>()
const cache = new Map<string, { expires: number; reading: ReturnType<typeof readProfile> }>()
function reading(id: string) {
  const saved = cache.get(id)
  if (saved && Date.now() < saved.expires) return saved.reading
  const pending = readProfile(id)
  cache.set(id, { expires: Date.now() + 300_000, reading: pending })
  void pending.catch(() => { if (cache.get(id)?.reading === pending) cache.delete(id) })
  return pending
}

export async function setupQuotaStatus(ctx: Plugin.Context) {
  async function accounts() {
    const integration = await ctx.integration.get({ integrationID: "openai" })
    return integration.data.connections.filter(account => account.type === "credential" && account.method === "oauth")
  }
  async function credential(input: unknown) {
    const { id } = input as { id: string }
    if (!(await accounts()).some(account => account.id === id)) throw new Error("Unknown OpenAI credential")
    return id
  }
  await ctx.rpc.register(quotaRpc, {
    accounts: async () => {
      const [available, active] = await Promise.all([accounts(), ctx.integration.connection.active("openai")])
      return Promise.all(available.map(async account => {
        const id = account.id
        const row: QuotaAccount = { id, label: account.label, active: active?.type === "credential" && active.id === id,
          windows: [], state: "connect", description: "", identity: "", resetCredits: null }
        const link = await ctx.storage.get(`profile/${id}`)
        if (attempts.has(id)) return { ...row, state: "authorizing" }
        if (loginErrors.has(id)) return { ...row, state: "reconnect", description: "Sign-in expired or failed." }
        if (!link) return row
        try {
          const profile = await reading(id)
          if (!profile) return { ...row, state: "reconnect" }
          row.description = profile.description
          row.identity = profile.identity
          if (profile.identity !== link) return { ...row, state: "confirm" }
          return { ...row, windows: profile.windows, resetCredits: profile.resetCredits, state: profile.unavailable ? "unavailable" : "linked" }
        } catch { return { ...row, state: "unavailable" } }
      }))
    },
    redeem: async input => {
      const id = await credential(input)
      const { identity, idempotencyKey } = input as { identity: string; idempotencyKey: string }
      if (!identity || await ctx.storage.get(`profile/${id}`) !== identity) throw new Error("Confirm the linked account first.")
      if (attempts.has(id) || redeeming.has(id)) throw new Error("Another account operation is in progress.")
      redeeming.add(id)
      try {
        const outcome = await consumeResetCredit(id, identity, idempotencyKey)
        if (outcome === "reset" || outcome === "alreadyRedeemed") await ctx.storage.remove(`quota/${id}`)
        return { outcome }
      } finally {
        cache.delete(id)
        redeeming.delete(id)
      }
    },
    connect: async input => {
      const id = await credential(input)
      if (redeeming.has(id)) throw new Error("A reset is in progress.")
      const existing = attempts.get(id)
      if (existing) return existing
      let ready!: (prompt: DevicePrompt) => void
      let failed!: (error: unknown) => void
      const prompt = new Promise<DevicePrompt>((resolve, reject) => { ready = resolve; failed = reject })
      attempts.set(id, prompt)
      loginErrors.delete(id)
      void (async () => {
        try {
          // Persist the unconfirmed state first, including across service restarts.
          await ctx.storage.set(`profile/${id}`, "pending")
          await loginProfile(id, ready)
        } catch (error) {
          loginErrors.add(id)
          failed(error)
        } finally {
          attempts.delete(id)
          cache.delete(id)
        }
      })()
      return prompt
    },
    confirm: async input => {
      const id = await credential(input)
      const profile = await reading(id)
      if (attempts.has(id) || !profile || profile.identity !== (input as { identity: string }).identity) {
        throw new Error("Profile changed; check the identity again")
      }
      await ctx.storage.set(`profile/${id}`, profile.identity)
      return {}
    },
  })
}
