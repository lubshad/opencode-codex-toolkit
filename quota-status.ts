import type { Plugin } from "@opencode/plugin"
import { mkdir, readFile, rm, writeFile } from "node:fs/promises"
import { join } from "node:path"
import { decryptTransfer, encryptTransfer, transferCodexAuth, transferCredential } from "./account-transfer"
import { consumeResetCredit, isCodexAvailable, loginProfile, readProfile, type ProfileReading } from "./codex-quota"
import { exportErrors, type ExportError } from "./export-errors"
import { profileName, profilesDirectory } from "./profile-cleanup"
import { quotaRpc, type QuotaAccount, type SignInMethod, type SignInPrompt } from "./quota-rpc"

const attempts = new Map<string, {
  method: SignInMethod
  controller: AbortController
  prompt: Promise<SignInPrompt>
  done: Promise<void>
}>()
const loginErrors = new Set<string>()
const redeeming = new Set<string>()
const transferring = new Set<string>()
const quotaCacheMs = 300_000
const cache = new Map<string, {
  expires: number
  reading: ReturnType<typeof readProfile>
  profile?: ProfileReading | null
}>()
function reading(id: string) {
  const saved = cache.get(id)
  if (saved && Date.now() < saved.expires) return saved.reading
  const entry = { expires: Date.now() + quotaCacheMs, reading: readProfile(id), profile: saved?.profile }
  cache.set(id, entry)
  void entry.reading.then(profile => {
    entry.profile = profile
  }, () => {
    if (cache.get(id) === entry) cache.delete(id)
  })
  return entry.reading
}

export async function cachedQuotaWindows(ctx: Plugin.Context, id: string, now: number) {
  const entry = cache.get(id)
  const profile = entry?.profile
  if (!entry || !profile || profile.unavailable) return []
  if (profile.identity !== await ctx.storage.get(`profile/${id}`) || cache.get(id) !== entry) return []
  // A dated reading can guide rotation until its window resets. An undated
  // reading is only useful during the normal cache lifetime.
  return profile.windows.filter(window => now < (window.reset ?? window.observed + quotaCacheMs))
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
  async function transfer<T>(id: string, run: () => Promise<T>) {
    if (attempts.has(id) || redeeming.has(id) || transferring.has(id)) throw new Error("Another account operation is in progress.")
    transferring.add(id)
    try {
      return await run()
    } finally {
      transferring.delete(id)
      cache.delete(id)
    }
  }
  async function connection(id: string) {
    const saved = (await accounts()).find(account => account.id === id)
    if (!saved) throw new Error("Unknown OpenAI credential")
    return { label: saved.label, value: transferCredential(await ctx.integration.connection.resolve(saved)) }
  }
  async function quotaAccounts(available: Awaited<ReturnType<typeof accounts>>, activeID: string | undefined, codexAvailable: boolean) {
    return Promise.all(available.map(async account => {
      const id = account.id
      const row: QuotaAccount = { id, label: account.label, active: activeID === id,
        windows: [], state: "connect", description: "", identity: "", resetCredits: null }
      if (!codexAvailable) return { ...row, state: "unavailable" }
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
  }
  await ctx.rpc.register(quotaRpc, {
    accounts: async () => {
      const [available, active] = await Promise.all([accounts(), ctx.integration.connection.active("openai")])
      return quotaAccounts(available, active?.type === "credential" ? active.id : undefined, true)
    },
    status: async input => {
      const { activeOnly } = input as { activeOnly?: boolean }
      const [available, active, codexAvailable] = await Promise.all([
        accounts(), ctx.integration.connection.active("openai"), isCodexAvailable(),
      ])
      const activeID = active?.type === "credential" ? active.id : undefined
      const selected = activeOnly ? available.filter(account => account.id === activeID) : available
      return { codexAvailable, accounts: await quotaAccounts(selected, activeID, codexAvailable) }
    },
    switchAccount: async input => {
      const id = await credential(input)
      await ctx.credential.activate({ credentialID: id })
      return {}
    },
    redeem: async input => {
      const id = await credential(input)
      const { identity, idempotencyKey } = input as { identity: string; idempotencyKey: string }
      if (!identity || await ctx.storage.get(`profile/${id}`) !== identity) throw new Error("Confirm the linked account first.")
      if (attempts.has(id) || redeeming.has(id) || transferring.has(id)) throw new Error("Another account operation is in progress.")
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
      const { method = "browser" } = input as { method?: SignInMethod }
      for (let existing = attempts.get(id); existing; existing = attempts.get(id)) {
        if (!existing.controller.signal.aborted) {
          if (existing.method === method) return existing.prompt
          existing.controller.abort()
        }
        // Wait for Codex to exit before another process can write to this profile.
        await existing.done
      }
      if (redeeming.has(id) || transferring.has(id)) throw new Error("Another account operation is in progress.")
      const controller = new AbortController()
      let ready!: (prompt: SignInPrompt) => void
      let failed!: (error: unknown) => void
      const prompt = new Promise<SignInPrompt>((resolve, reject) => { ready = resolve; failed = reject })
      loginErrors.delete(id)
      cache.delete(id)
      const done = Promise.resolve().then(async () => {
        try {
          // Persist the unconfirmed state first, including across service restarts.
          await ctx.storage.set(`profile/${id}`, "pending")
          await loginProfile(id, method, ready, controller.signal)
        } catch (error) {
          if (!controller.signal.aborted) loginErrors.add(id)
          failed(error)
        } finally {
          attempts.delete(id)
          cache.delete(id)
        }
      })
      attempts.set(id, { method, controller, prompt, done })
      return prompt
    },
    confirm: async input => {
      const id = await credential(input)
      const profile = await reading(id)
      if (attempts.has(id) || transferring.has(id) || !profile || profile.identity !== (input as { identity: string }).identity) {
        throw new Error("Profile changed; check the identity again")
      }
      await ctx.storage.set(`profile/${id}`, profile.identity)
      return {}
    },
    exportAccount: async (input, context) => {
      const { id, passphrase } = input as { id: string; passphrase: string }
      const failed = (reason: ExportError) => context.error("export_failed", exportErrors[reason], { reason })
      if (attempts.has(id) || redeeming.has(id) || transferring.has(id)) return failed("busy")
      return transfer(id, async () => {
        const saved = await connection(id).catch(() => undefined)
        if (!saved) return failed("credential")
        let profile: ProfileReading | null
        let codex: ReturnType<typeof transferCodexAuth>
        try {
          profile = await readProfile(id)
          if (!profile || await ctx.storage.get(`profile/${id}`) !== profile.identity) return failed("profile")
          const auth = await readFile(join(profilesDirectory, profileName(id), "auth.json"), "utf8")
          codex = transferCodexAuth(JSON.parse(auth))
        } catch {
          return failed("profile")
        }
        try {
          return { bundle: await encryptTransfer({
            label: saved.label, sourceID: id, credential: saved.value, codex, identity: profile.identity,
          }, passphrase) }
        } catch {
          return failed("backup")
        }
      })
    },
    restoreProfile: async input => {
      const { id, passphrase, bundle } = input as { id: string; passphrase: string; bundle: string }
      return transfer(id, async () => {
        const home = join(profilesDirectory, profileName(id))
        let created = false
        try {
          const account = await decryptTransfer(bundle, passphrase)
          const { value } = await connection(id)
          if (id === account.sourceID || value.refresh !== account.credential.refresh ||
            await ctx.storage.get(`profile/${id}`) != null) return { restored: false }
          await mkdir(profilesDirectory, { recursive: true, mode: 0o700 })
          await mkdir(home, { mode: 0o700 })
          created = true
          await writeFile(join(home, "auth.json"), JSON.stringify(account.codex), { mode: 0o600, flag: "wx" })
          const profile = await readProfile(id)
          if (profile?.identity !== account.identity || profile.unavailable) return { restored: false }
          await ctx.storage.set(`profile/${id}`, "pending")
          created = false
          return { restored: true }
        } catch {
          return { restored: false }
        } finally {
          if (created) await rm(home, { recursive: true, force: true }).catch(() => {})
        }
      })
    },
  })
}
