import type { Plugin } from "@opencode/plugin"
import type { ResetWindow } from "../quota/rpc"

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
type Endpoint = typeof accountsCheck | "wham/profiles/me" | "wham/usage" | "wham/rate-limit-reset-credits" | "wham/rate-limit-reset-credits/consume" | "codex/images/generations" | "codex/images/edits" | "codex/responses"

function authHeaders(login: LegacyLogin, accept: string, hasBody: boolean) {
  return {
    authorization: `Bearer ${login.access}`,
    accept,
    originator: "opencode",
    ...(login.accountID ? { "chatgpt-account-id": login.accountID } : {}),
    ...(hasBody ? { "content-type": "application/json" } : {}),
  }
}

async function api(login: LegacyLogin, endpoint: Endpoint, body?: object, signal?: AbortSignal) {
  const timeout = AbortSignal.timeout(endpoint === accountsCheck ? 3_000 : endpoint.startsWith("codex/images/") ? 30 * 60_000 : 15_000)
  const response = await fetch(`https://chatgpt.com/backend-api/${endpoint}`, {
    method: body ? "POST" : "GET", redirect: "error", signal: signal ? AbortSignal.any([signal, timeout]) : timeout,
    headers: authHeaders(login, "application/json", !!body),
    body: body ? JSON.stringify(body) : undefined,
  })
  if (!response.ok) {
    await response.body?.cancel()
    throw new Error(`Codex ${endpoint} returned HTTP ${response.status}.`)
  }
  return response.json()
}

export async function readDailyUsage(login: LegacyLogin) {
  const data = await api(login, "wham/profiles/me")
  const buckets = data?.stats?.daily_usage_buckets
  if (!Array.isArray(buckets)) throw new Error("Daily token history unavailable.")
  const days: Record<string, number> = {}
  for (const bucket of buckets) {
    const date = bucket?.start_date
    if (typeof date !== "string" || !/^\d{4}-\d\d-\d\d$/.test(date) ||
      !Number.isFinite(Date.parse(date)) || new Date(date).toISOString().slice(0, 10) !== date ||
      !Number.isSafeInteger(bucket.tokens) || bucket.tokens < 0 || date in days)
      throw new Error("Invalid daily token history.")
    days[date] = bucket.tokens
  }
  return days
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
  const account = data.accounts.find((entry: { id?: string } | null) => entry?.id === login.accountID)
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

const caps = new Set([
  "subscription_sharing_usage_limit_exceeded",
  "subscription_sharing_workplace_individual_usage_limit_exceeded",
  "usage_limit_reached",
])

export function parseJson(body: string) {
  try { return JSON.parse(body) } catch { return undefined }
}

export function usageCap(payload: any) {
  const error = payload?.error ?? payload?.response?.error ?? payload
  if (![error?.code, error?.type, payload?.code].some(value => caps.has(value))) return
  const now = Date.now()
  const reset = [Number(error.resets_at) * 1000, now + Number(error.resets_in_seconds) * 1000]
    .find(time => time > now && time <= 8.64e15)
  return { reset }
}

function retryAfterMs(response: Response, now: number) {
  const header = response.headers.get("retry-after") ?? ""
  const until = /^\d+$/.test(header) ? now + Number(header) * 1000 : Date.parse(header)
  return until > now && until <= 8.64e15 ? until : undefined
}

export class CodexWarmError extends Error {
  readonly status: number
  readonly isCap: boolean
  readonly capReset?: number

  constructor(message: string, details: { status: number; isCap: boolean; capReset?: number }) {
    super(message)
    this.status = details.status
    this.isCap = details.isCap
    this.capReset = details.capReset
  }
}

/** Sends a minimal stateless Codex response request to activate the account's 5-hour quota window. */
export async function warmAccount(login: LegacyLogin, model: string, signal?: AbortSignal) {
  const timeout = AbortSignal.timeout(15_000)
  const response = await fetch("https://chatgpt.com/backend-api/codex/responses", {
    method: "POST",
    redirect: "error",
    signal: signal ? AbortSignal.any([signal, timeout]) : timeout,
    headers: authHeaders(login, "text/event-stream", true),
    body: JSON.stringify({
      model,
      instructions: "Reply with ok.",
      input: [{ type: "message", role: "user", content: [{ type: "input_text", text: "hi" }] }],
      store: false,
      stream: true,
    }),
  })
  if (!response.ok) {
    const body = await response.text().catch(() => "")
    const cap = usageCap(parseJson(body))
    const isCap = response.status === 429 || !!cap
    const capReset = cap?.reset ?? retryAfterMs(response, Date.now())
    throw new CodexWarmError(`Codex codex/responses returned HTTP ${response.status}.`, {
      status: response.status, isCap, capReset,
    })
  }
  if (!response.body) throw new Error("Missing Codex warm response stream")
  const reader = response.body.getReader()
  const decoder = new TextDecoder()
  let pending = ""
  let size = 0
  try {
    while (size < 256 * 1024) {
      const { value, done } = await reader.read()
      if (done) break
      size += value.byteLength
      pending += decoder.decode(value, { stream: true })
      let boundary
      while ((boundary = /\r\n\r\n|\n\n|\r\r/.exec(pending))) {
        const frame = pending.slice(0, boundary.index)
        pending = pending.slice(boundary.index + boundary[0].length)
        const data = frame.split(/\r\n|\r|\n/).filter(line => line.startsWith("data:"))
          .map(line => line.slice(5).trimStart()).join("\n")
        if (!data) continue
        if (data === "[DONE]") throw new Error("Codex warm stream ended before completion")
        const payload = parseJson(data)
        if (payload?.type === "response.completed") {
          const reply = payload.response
          if (reply?.status === "completed" && Array.isArray(reply.output) &&
              reply.output.some((item: any) => item?.type === "message" && item.role === "assistant" &&
                Array.isArray(item.content) && item.content.some((part: any) =>
                  part?.type === "output_text" && typeof part.text === "string" && part.text.trim()))) return
          throw new Error("Missing completed Codex warm reply")
        }
        if (["error", "response.failed", "response.incomplete", "response.cancelled"].includes(payload?.type)) {
          const cap = usageCap(payload)
          throw new CodexWarmError("Codex warm response failed.", {
            status: response.status, isCap: !!cap, capReset: cap?.reset,
          })
        }
      }
    }
    throw new Error("Codex warm stream ended without a completed reply")
  } finally {
    void reader.cancel().catch(() => {})
  }
}
