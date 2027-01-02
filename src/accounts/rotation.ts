import type { Plugin } from "@opencode/plugin"
import type { ResetWindow } from "../quota/rpc"
import { tokenFingerprint, type AccountReadings } from "./readings"
import { legacyLogin, legacyMethod, parseJson, usageCap } from "../auth/legacy-codex.ts"

const provider = { providerID: "openai" }
const startupFrames = new Set(["response.created", "response.in_progress", "response.metadata"])

type Source = { id: string; fingerprint: string; verified: boolean }
type Failure = "unauthorized" | NonNullable<ReturnType<typeof usageCap>>

function startupFrame(data: string): "startup" | Failure | undefined {
  const payload = parseJson(data)
  if (startupFrames.has(payload?.type)) return "startup"
  if (payload?.type === "error" || payload?.type === "response.failed")
    return payload.status === 401 ? "unauthorized" : usageCap(payload)
}

// Inspect only the startup frames. After any output or tool work, replaying a
// request could duplicate it. The untouched branch streams through normally.
async function earlyFailure(response: Response): Promise<Failure | undefined> {
  if (response.status === 401) return "unauthorized"
  if (response.status >= 400) return usageCap(parseJson(await response.clone().text()))
  const contentType = response.headers.get("content-type")
  if (!response.body || (contentType && !contentType.startsWith("text/event-stream"))) return
  const reader = response.clone().body!.getReader()
  const decoder = new TextDecoder()
  let pending = ""
  let size = 0
  try {
    while (size < 256 * 1024) {
      const { value, done } = await reader.read()
      if (done) return
      size += value.byteLength
      pending += decoder.decode(value, { stream: true })
      let boundary
      while ((boundary = /\r\n\r\n|\n\n|\r\r/.exec(pending))) {
        const frame = pending.slice(0, boundary.index)
        pending = pending.slice(boundary.index + boundary[0].length)
        const data = frame.split(/\r\n|\r|\n/).filter(line => line.startsWith("data:"))
          .map(line => line.slice(5).trimStart()).join("\n")
        if (!data) continue
        const result = startupFrame(data)
        if (result !== "startup") return result
      }
    }
  } finally {
    // A tee's cancellation can wait for its other reader. Never await it.
    void reader.cancel().catch(() => {})
  }
}

let switching = Promise.resolve()
const minimumHeadroom = 10
const weeklyMinutes = 7 * 24 * 60

function rankingReset({ minutes, reset }: ResetWindow) {
  if (reset === null) return Infinity
  if (minutes === 300) return Math.floor(reset / 60_000) * 60_000
  if (minutes !== weeklyMinutes) return reset
  return new Date(reset).setMinutes(0, 0, 0)
}

type RankedWindow = { reset: number; remaining: number }
const unknownWindow = { reset: Infinity, remaining: -1 }

function compareWindow(a: RankedWindow, b: RankedWindow) {
  return a.reset - b.reset || b.remaining - a.remaining
}

function quotaPriority(windows: ResetWindow[]) {
  const known = windows.flatMap(window => window.remaining === null ? [] :
    [{ remaining: window.remaining, reset: rankingReset(window) }])
  const tier = !known.length ? 1 : known.some(w => w.remaining < minimumHeadroom) ? 2 : 0
  const [first = unknownWindow, second = unknownWindow] = known.sort(compareWindow)
  return { tier, first, second }
}

type Candidate = { account: { id: string }; accountID: string; priority: ReturnType<typeof quotaPriority> }

function compareQuota({ priority: a }: Candidate, { priority: b }: Candidate) {
  return a.tier - b.tier || compareWindow(a.first, b.first) || compareWindow(a.second, b.second)
}

type RotationReadings = Pick<AccountReadings, "recordCap" | "rotation" | "history" | "recordUse" | "lastUse" | "rejectLogin" | "rejectedLogin">

async function rankCandidates(candidates: Candidate[], readings: RotationReadings, now: number) {
  candidates.sort(compareQuota)
  for (let start = 0; start < candidates.length;) {
    let end = start + 1
    while (end < candidates.length && compareQuota(candidates[start], candidates[end]) === 0) end++
    if (end > start + 1) {
      const group = candidates.slice(start, end)
      const ranked = await Promise.all(group.map(async candidate => {
        const { account, accountID } = candidate
        const [tokens, lastUse] = await Promise.all([
          readings.history.cachedMonth(account.id, accountID, now).catch(() => undefined),
          readings.lastUse(account.id, accountID).catch(() => undefined),
        ])
        return { candidate, tokens, lastUse }
      }))
      // Skip an incomplete comparison for the whole group to keep sorting transitive.
      const compareTokens = ranked.every(row => row.tokens !== undefined)
      const compareUse = ranked.every(row => row.lastUse !== undefined)
      ranked.sort((a, b) => (compareTokens ? a.tokens! - b.tokens! : 0) ||
        (compareUse ? a.lastUse! - b.lastUse! : 0))
      candidates.splice(start, group.length, ...ranked.map(row => row.candidate))
    }
    start = end
  }
}

export async function setupAccountRotation(
  ctx: Plugin.Context,
  readings: RotationReadings,
) {
  const requests = new WeakMap<Request, Source>()
  const sockets = new Map<string, Source>()
  const switched = `Retry with the newly selected ChatGPT account (${crypto.randomUUID()}).`

  async function rotate({ id, fingerprint }: Source, failure: Failure) {
    const now = Date.now()
    if (failure === "unauthorized") readings.rejectLogin(id, fingerprint)
    else await readings.recordCap(id, now, failure.reset)
    const activeID = async () => {
      const active = await ctx.integration.connection.active("openai")
      if (active?.type === "credential" && active.method === "oauth") return active.id
    }
    const selected = await activeID()
    if (!selected) return
    const result = await ctx.integration.get({ integrationID: "openai" })
    let earliest = Infinity
    type Account = Extract<typeof result.data.connections[number], { type: "credential" }>
    const candidates: (Candidate & { account: Account })[] = []
    // Check independent candidates concurrently. Rank in connection order so
    // response latency never breaks ties between equally eligible accounts.
    const checks = await Promise.all(result.data.connections.map(async account => {
      if (account.type !== "credential" || account.method !== "oauth" || account.status) return
      if (account.id !== id && selected !== id && account.id !== selected) return
      let accountID = ""
      const state = await readings.rotation(account.id, now, account.id === id ? undefined : async () => {
        const login = legacyLogin(await ctx.integration.connection.resolve(account))
        accountID = login?.accountID ?? ""
        return login
      }).catch(() => undefined)
      return state && { account, accountID, state }
    }))
    for (const check of checks) {
      if (!check) continue
      const { account, state: { cooldown, windows, unavailable } } = check
      if (cooldown) {
        if (cooldown.known) earliest = Math.min(earliest, cooldown.until)
        continue
      }
      const exhausted = windows.filter(window => window.remaining === 0)
      if (exhausted.length) {
        const reset = Math.max(...exhausted.map(window => window.reset ?? Infinity))
        earliest = Math.min(earliest, reset)
        continue
      }
      if (account.id !== id && !unavailable) candidates.push({ account, accountID: check.accountID, priority: quotaPriority(windows) })
    }
    await rankCandidates(candidates, readings, now)
    for (const { account } of candidates) {
      const credential = await ctx.integration.connection.resolve(account).catch(() => undefined)
      const login = legacyLogin(credential)
      if (!login || readings.rejectedLogin(account.id, login.access)) continue
      const active = await activeID()
      // Another request may have rotated while this one was in flight. Use
      // the eligible account already selected without changing it again.
      if (active === account.id) return { switched: true } as const
      if (active !== id || selected !== id) return
      await ctx.credential.activate({ credentialID: account.id })
      return { switched: true } as const
    }
    if (selected !== id || await activeID() !== id) return
    return { switched: false, earliest } as const
  }

  async function requestAccount(address: string, headers: Headers, socket: boolean) {
    const url = new URL(address)
    const scheme = socket ? "wss:" : "https:"
    if (url.origin !== `${scheme}//chatgpt.com` || url.pathname !== "/backend-api/codex/responses") return
    const active = await ctx.integration.connection.active("openai")
    if (active?.type !== "credential" || active.method !== "oauth") return
    const bearer = headers.get("authorization")?.match(/^Bearer (\S+)$/)?.[1]
    if (!bearer) return
    const source = { id: active.id, fingerprint: tokenFingerprint(bearer) }
    const credential = await ctx.integration.connection.resolve(active).catch(() => undefined)
    // An expired browser sign-in can already be unreadable by the request hook.
    // Only a 401 on this workspace request may trigger recovery in that case.
    if (!credential && headers.get("chatgpt-account-id")) return { ...source, verified: false }
    if (credential?.type !== "oauth" || credential.methodID !== legacyMethod) return
    if (headers.get("authorization") !== `Bearer ${credential.access}`) return
    await readings.recordUse(active.id, legacyLogin(credential)?.accountID ?? "").catch(() => {})
    return { ...source, verified: true }
  }

  await ctx.session.hook("http.request", async ({ request }) => {
    const source = await requestAccount(request.url, request.headers, false)
    if (source) requests.set(request, source)
  }, provider)

  async function recover(source: Source, failure: Failure) {
    if (!source.verified && failure !== "unauthorized") return
    const pending = switching.then(() => rotate(source, failure))
    switching = pending.then(() => {}, () => {})
    const next = await pending
    if (!next) return
    return next.switched
      ? { status: 503, code: "server_error", message: switched }
      : { status: 400, code: "invalid_request_error", message: failure === "unauthorized"
        ? "No available ChatGPT account. Reconnect a sign-in in Codex Usage." : exhausted(next.earliest) }
  }

  function exhausted(earliest: number) {
    const reset = Number.isFinite(earliest) ? ` Earliest reported reset: ${new Date(earliest).toISOString()}.` : ""
    return `No available ChatGPT account after reaching the usage cap.${reset}`
  }

  await ctx.session.hook("retry", async event => {
    if (event.error.message.includes(switched) || event.error.response?.body.includes(switched))
      event.decision = { retry: true, delay: 0 }
  }, provider)

  await ctx.session.hook("experimental.ws.handshake", async event => {
    sockets.delete(event.sessionID)
    const source = await requestAccount(event.url, new Headers(event.headers), true)
    if (source) sockets.set(event.sessionID, source)
  }, provider)

  await ctx.session.hook("experimental.ws.receive", async event => {
    const source = sockets.get(event.sessionID)
    if (!source) return
    const failure = startupFrame(event.frame)
    if (failure === "startup") return
    sockets.delete(event.sessionID)
    if (!failure) return
    const next = await recover(source, failure)
    if (!next) return
    event.frame = JSON.stringify({ type: "error", status: next.status, error: {
      type: next.code, code: next.code, message: next.message,
    } })
  }, provider)

  await ctx.session.hook("experimental.idle", async event => {
    sockets.delete(event.sessionID)
  })

  await ctx.session.hook("http.response", async event => {
    const { request } = event
    const source = requests.get(request)
    if (!source) return
    const response = event.response
    const failure = await earlyFailure(response)
    if (!failure || request.signal.aborted) return
    if (failure !== "unauthorized" && !failure.reset) {
      const retryAfter = response.headers.get("retry-after") ?? ""
      const until = /^\d+$/.test(retryAfter) ? Date.now() + Number(retryAfter) * 1000 : Date.parse(retryAfter)
      if (until > Date.now() && until <= 8.64e15) failure.reset = until
    }
    const next = await recover(source, failure)
    if (!next) return
    void response.body?.cancel().catch(() => {})
    event.response = Response.json({ error: { message: next.message, type: next.code } }, { status: next.status })
  }, provider)
}
