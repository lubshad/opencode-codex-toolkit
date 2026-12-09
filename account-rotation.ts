import type { Plugin } from "@opencode/plugin"
import type { ResetWindow } from "./quota-rpc"
import type { AccountReadings } from "./account-readings"
import { legacyMethod } from "./legacy-codex.ts"

const provider = { providerID: "openai" }
const caps = new Set([
  "subscription_sharing_usage_limit_exceeded",
  "subscription_sharing_workplace_individual_usage_limit_exceeded",
  "usage_limit_reached",
])

function parse(body: string) {
  try { return JSON.parse(body) } catch { return undefined }
}

const startupFrames = new Set(["response.created", "response.in_progress", "response.metadata"])

function usageCap(payload: any) {
  const error = payload?.error ?? payload?.response?.error ?? payload
  if (![error?.code, error?.type, payload?.code].some(value => caps.has(value))) return
  const now = Date.now()
  const reset = [Number(error.resets_at) * 1000, now + Number(error.resets_in_seconds) * 1000]
    .find(time => time > now && time <= 8.64e15)
  return { reset }
}

function startupFrame(data: string): "startup" | ReturnType<typeof usageCap> {
  const payload = parse(data)
  if (startupFrames.has(payload?.type)) return "startup"
  if (payload?.type === "error" || payload?.type === "response.failed") return usageCap(payload)
}

// Inspect only the startup frames. After any output or tool work, replaying a
// request could duplicate it. The untouched branch streams through normally.
async function earlyCap(response: Response) {
  if (response.status >= 400) return usageCap(parse(await response.clone().text()))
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

function quotaPriority(windows: ResetWindow[]) {
  const limiting = windows.flatMap(({ remaining, reset }) => remaining === null ? [] : [{ remaining, reset: reset ?? Infinity }])
    .sort((a, b) => a.remaining - b.remaining || a.reset - b.reset)[0]
  const remaining = limiting?.remaining ?? -1
  const tier = remaining >= minimumHeadroom ? 0 : remaining < 0 ? 1 : 2
  return { tier, remaining, reset: tier === 0 ? limiting?.reset ?? Infinity : Infinity }
}

export async function setupAccountRotation(
  ctx: Plugin.Context,
  readings: Pick<AccountReadings, "recordCap" | "rotation">,
) {
  const requests = new WeakMap<Request, string>()
  const sockets = new Map<string, string>()
  const switched = `Retry with the newly selected ChatGPT account (${crypto.randomUUID()}).`

  async function rotate(id: string, reset: number | undefined) {
    const now = Date.now()
    await readings.recordCap(id, now, reset)
    const activeID = async () => {
      const active = await ctx.integration.connection.active("openai")
      if (active?.type === "credential" && active.method === "oauth") return active.id
    }
    const selected = await activeID()
    if (!selected) return
    const result = await ctx.integration.get({ integrationID: "openai" })
    let earliest = Infinity
    type Account = Extract<typeof result.data.connections[number], { type: "credential" }>
    const candidates: { account: Account; priority: ReturnType<typeof quotaPriority> }[] = []
    for (const account of result.data.connections) {
      if (account.type !== "credential" || account.method !== "oauth" || account.status) continue
      if (account.id === id) {
        const { cooldown } = await readings.rotation(id, now)
        if (cooldown?.known) earliest = Math.min(earliest, cooldown.until)
        continue
      }
      if (selected !== id && account.id !== selected) continue
      const { cooldown, windows } = await readings.rotation(account.id, now)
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
      candidates.push({ account, priority: quotaPriority(windows) })
    }
    candidates.sort(({ priority: a }, { priority: b }) =>
      a.tier - b.tier || a.reset - b.reset || b.remaining - a.remaining)
    for (const { account } of candidates) {
      const credential = await ctx.integration.connection.resolve(account).catch(() => undefined)
      if (credential?.type !== "oauth" || credential.methodID !== legacyMethod) continue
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
    const credential = await ctx.integration.connection.resolve(active)
    if (credential?.type !== "oauth" || credential.methodID !== legacyMethod) return
    if (headers.get("authorization") !== `Bearer ${credential.access}`) return
    return active.id
  }

  await ctx.session.hook("http.request", async ({ request }) => {
    const id = await requestAccount(request.url, request.headers, false)
    if (id) requests.set(request, id)
  }, provider)

  async function recover(id: string, reset: number | undefined) {
    const pending = switching.then(() => rotate(id, reset))
    switching = pending.then(() => {}, () => {})
    const next = await pending
    if (!next) return
    return next.switched
      ? { status: 503, code: "server_error", message: switched }
      : { status: 400, code: "invalid_request_error", message: exhausted(next.earliest) }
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
    const id = await requestAccount(event.url, new Headers(event.headers), true)
    if (id) sockets.set(event.sessionID, id)
  }, provider)

  await ctx.session.hook("experimental.ws.receive", async event => {
    const id = sockets.get(event.sessionID)
    if (!id) return
    const cap = startupFrame(event.frame)
    if (cap === "startup") return
    sockets.delete(event.sessionID)
    if (!cap) return
    const next = await recover(id, cap.reset)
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
    const id = requests.get(request)
    if (!id) return
    const response = event.response
    const cap = await earlyCap(response)
    if (!cap || request.signal.aborted) return
    const retryAfter = response.headers.get("retry-after") ?? ""
    const until = /^\d+$/.test(retryAfter) ? Date.now() + Number(retryAfter) * 1000 : Date.parse(retryAfter)
    const reset = cap.reset ?? (until > Date.now() && until <= 8.64e15 ? until : undefined)
    const next = await recover(id, reset)
    if (!next) return
    void response.body?.cancel().catch(() => {})
    event.response = Response.json({ error: { message: next.message, type: next.code } }, { status: next.status })
  }, provider)
}
