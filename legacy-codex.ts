import type { Plugin } from "@opencode/plugin"
import type { ResetWindow } from "./quota-rpc"

export const legacyMethod = "chatgpt-browser"
export type LegacyLogin = { access: string; accountID: string }

export function legacyLogin(value: unknown): LegacyLogin | undefined {
  const credential = value as { type?: string; methodID?: string; access?: string; metadata?: { accountID?: string } } | undefined
  if (credential?.type !== "oauth" || credential.methodID !== legacyMethod || !credential.access) return
  return { access: credential.access, accountID: credential.metadata?.accountID ?? "" }
}

export async function savedLogin(ctx: Plugin.Context, id: string) {
  const { data } = await ctx.integration.get({ integrationID: "openai" })
  const account = data.connections.find(item => item.type === "credential" && item.id === id)
  const login = account && legacyLogin(await ctx.integration.connection.resolve(account))
  if (!login) throw new Error("Reconnect this account with Codex browser (legacy) in Codex Usage.")
  return login
}

const accountsCheck = "wham/accounts/check"
type Endpoint = typeof accountsCheck | "wham/usage" | "wham/rate-limit-reset-credits" | "wham/rate-limit-reset-credits/consume" | "codex/images/generations" | "codex/images/edits"

async function api(login: LegacyLogin, endpoint: Endpoint, body?: object, signal?: AbortSignal) {
  const timeout = AbortSignal.timeout(endpoint === accountsCheck ? 3_000 : endpoint.startsWith("codex/images/") ? 30 * 60_000 : 15_000)
  const response = await fetch(`https://chatgpt.com/backend-api/${endpoint}`, {
    method: body ? "POST" : "GET", redirect: "error", signal: signal ? AbortSignal.any([signal, timeout]) : timeout,
    headers: { authorization: `Bearer ${login.access}`, accept: "application/json", originator: "opencode",
      ...(login.accountID ? { "chatgpt-account-id": login.accountID } : {}),
      ...(body ? { "content-type": "application/json" } : {}) },
    body: body ? JSON.stringify(body) : undefined,
  })
  if (!response.ok) {
    await response.body?.cancel()
    throw new Error(`Codex ${endpoint} returned HTTP ${response.status}.`)
  }
  return response.json()
}

export async function readUsage(login: LegacyLogin, signal?: AbortSignal) {
  const data = await api(login, "wham/usage", undefined, signal)
  if (typeof data.email !== "string" || !data.email || typeof data.account_id !== "string" || !data.account_id ||
    (login.accountID && data.account_id !== login.accountID)) throw new Error("Could not verify the Codex workspace.")
  const observed = Date.now()
  const windows: ResetWindow[] = []
  for (const w of [data.rate_limit?.primary_window, data.rate_limit?.secondary_window]) {
    if (!Number.isFinite(w?.limit_window_seconds) || w.limit_window_seconds <= 0) continue
    windows.push({ minutes: w.limit_window_seconds / 60, observed, source: "OpenAI response",
      remaining: Number.isFinite(w.used_percent) ? Math.max(0, Math.min(100, 100 - w.used_percent)) : null,
      reset: Number.isSafeInteger(w.reset_at) ? w.reset_at * 1000 : null })
  }
  const count = data.rate_limit_reset_credits?.available_count
  const plan = typeof data.plan_type === "string" && data.plan_type ? data.plan_type : undefined
  return { identity: JSON.stringify([data.email.toLowerCase(), data.account_id]), observed,
    email: data.email as string, accountID: data.account_id as string, plan, windows,
    resetCredits: Number.isSafeInteger(count) && count >= 0 ? count as number : null,
    included: data.rate_limit?.allowed === true && data.rate_limit.limit_reached === false &&
      data.spend_control?.reached !== true && windows.length > 0 && windows.every(w => w.remaining !== null && w.remaining > 0),
    noPaidCredits: data.credits?.has_credits === false && data.credits?.unlimited === false }
}

export async function readWorkspaceName(login: LegacyLogin): Promise<string | undefined> {
  const data = await api(login, accountsCheck)
  if (!Array.isArray(data?.accounts)) return
  const account = data.accounts.find(entry => entry?.id === login.accountID)
  return typeof account?.name === "string" ? account.name.trim() || undefined : undefined
}

export async function availableCreditExpiries(login: LegacyLogin) {
  const data = await api(login, "wham/rate-limit-reset-credits")
  if (!Array.isArray(data?.credits)) throw new Error("Credit details unavailable.")
  const credits: { id: string; expiry: number | null }[] = []
  for (const credit of data.credits) {
    if (credit?.status !== "available") continue
    const expiry = credit.expires_at === null ? null : Date.parse(credit.expires_at)
    if (typeof credit.id !== "string" || !credit.id || (expiry !== null && !Number.isFinite(expiry)))
      throw new Error("Incomplete credit details.")
    credits.push({ id: credit.id, expiry })
  }
  return credits
}

export async function redeemCredit(login: LegacyLogin, identity: string, key: string) {
  if ((await readUsage(login)).identity !== identity) throw new Error("Account changed. Refresh the limits.")
  const result = await api(login, "wham/rate-limit-reset-credits/consume", { redeem_request_id: key })
  const outcomes: Record<string, string> = { reset: "reset", nothing_to_reset: "nothingToReset", no_credit: "noCredit", already_redeemed: "alreadyRedeemed" }
  if (!Object.hasOwn(outcomes, result.code)) throw new Error("Unknown reset outcome.")
  return outcomes[result.code]
}

export async function generateImage(login: LegacyLogin, prompt: string, references: { url: string }[], signal: AbortSignal) {
  const usage = await readUsage(login, signal)
  if (!usage.included || !usage.noPaidCredits) throw new Error("Could not verify available included usage without credit spending.")
  const images = references.map(ref => ({ image_url: ref.url }))
  const result = await api(login, images.length ? "codex/images/edits" : "codex/images/generations", {
    model: "gpt-image-2", prompt, n: 1, output_format: "png", ...(images.length ? { images } : {}),
  }, signal)
  const encoded = result.data?.[0]?.b64_json
  if (typeof encoded !== "string" || !encoded.length) throw new Error("Codex did not return an image.")
  return Buffer.from(encoded, "base64")
}
