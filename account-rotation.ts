import type { Plugin } from "@opencode/plugin"

const provider = { providerID: "openai" }
const caps = new Set([
  "subscription_sharing_usage_limit_exceeded",
  "subscription_sharing_workplace_individual_usage_limit_exceeded",
  "usage_limit_reached",
])

function usageCap(body: string) {
  try {
    const { error } = JSON.parse(body)
    if (!caps.has(error?.code) && !caps.has(error?.type)) return
    const absolute = Number(error.resets_at) * 1000
    const relative = Date.now() + Number(error.resets_in_seconds) * 1000
    const reset = [absolute, relative].find(time =>
      Number.isFinite(time) && time > Date.now() && time <= 8.64e15)
    return { reset }
  } catch {
    return
  }
}

// Credential activation affects all sessions. Serialize switches across instances
// of this plugin in the server process.
let switching = Promise.resolve()

export async function setupAccountRotation(ctx: Plugin.Context) {
  const requests = new WeakMap<Request, string>()
  const failures = new Map<string, { id: string; body: string; reset?: number }[]>()

  await ctx.session.hook("http.request", async event => {
    const { request } = event
    const url = new URL(request.url)
    if (url.origin !== "https://api.openai.com" || url.pathname !== "/v1/responses") return
    const active = await ctx.integration.connection.active("openai")
    if (active?.type !== "credential" || active.method !== "oauth") return
    const credential = await ctx.integration.connection.resolve(active)
    if (credential?.type !== "oauth" || credential.methodID !== "chatgpt-token-sharing") return
    // A physical retry can reuse the original model request. Bind the actual
    // outbound request to the currently selected account on every attempt.
    request.headers.set("authorization", `Bearer ${credential.access}`)
    requests.set(request, active.id)
  }, provider)

  await ctx.session.hook("http.response", async event => {
    const id = requests.get(event.request)
    if (!id) return
    if (event.response.status < 400) return
    const body = await event.response.clone().text()
    const cap = usageCap(body)
    if (!cap) return
    const retryAfter = event.response.headers.get("retry-after")
    const retryTime = retryAfter && /^\d+$/.test(retryAfter)
      ? Date.now() + Number(retryAfter) * 1000 : Date.parse(retryAfter ?? "")
    const reset = cap.reset ?? (retryTime > Date.now() && retryTime <= 8.64e15 ? retryTime : undefined)
    const pending = failures.get(event.sessionID) ?? []
    const failure = { id, body, reset }
    pending.push(failure)
    failures.set(event.sessionID, pending)
    // Canceled requests may never reach the retry hook.
    setTimeout(() => {
      const remaining = failures.get(event.sessionID)?.filter(entry => entry !== failure)
      if (remaining?.length) failures.set(event.sessionID, remaining)
      else failures.delete(event.sessionID)
    }, 60_000).unref()
  }, provider)

  await ctx.session.hook("retry", async event => {
    const pendingFailures = failures.get(event.sessionID)
    if (!pendingFailures) return
    const error = event.error as { response?: { body?: string }; message: string }
    const index = pendingFailures.findIndex(entry => entry.body === (error.response?.body ?? error.message))
    if (index < 0) return
    const [failure] = pendingFailures.splice(index, 1)
    if (!pendingFailures.length) failures.delete(event.sessionID)
    const rotate = async () => {
      const key = (id: string) => `quota/${id}`
      const now = Date.now()
      // Without a provider reset, permit a fresh probe after five minutes.
      await ctx.storage.set(key(failure.id), { until: failure.reset ?? now + 300_000, known: !!failure.reset })
      const result = await ctx.integration.get({ integrationID: "openai" })
      const active = await ctx.integration.connection.active("openai")
      if (active?.type !== "credential" || active.method !== "oauth") return
      let earliest = Infinity
      for (const account of result.data.connections) {
        if (account.type !== "credential" || account.method !== "oauth" || account.status) continue
        const cooldown = await ctx.storage.get(key(account.id)) as { until: number; known: boolean } | undefined
        if (cooldown && cooldown.until > now) {
          if (cooldown.known) earliest = Math.min(earliest, cooldown.until)
          continue
        }
        const credential = await ctx.integration.connection.resolve(account)
        if (credential?.type !== "oauth" || credential.methodID !== "chatgpt-token-sharing") continue
        if (active.id !== account.id) await ctx.credential.activate({ credentialID: account.id })
        event.decision = { retry: true, delay: 0 }
        return
      }
      event.decision = { retry: false }
      const reset = Number.isFinite(earliest) ? ` Earliest reported reset: ${new Date(earliest).toISOString()}.` : ""
      await ctx.session.synthetic({
        sessionID: event.sessionID, resume: false,
        text: `No available ChatGPT account after reaching the usage cap.${reset}`,
      })
    }
    const pending = switching.then(rotate)
    switching = pending.catch(() => {})
    await pending
  }, provider)
}
