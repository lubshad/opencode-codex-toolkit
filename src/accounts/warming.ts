import type { Plugin } from "@opencode/plugin"
import type { AccountReadings } from "./readings"
import { CodexWarmError, legacyLogin, legacyMethod, warmAccount } from "../auth/legacy-codex"

const provider = { providerID: "openai" }
const cycleStorageKey = "warm-cycle"
const weeklyMinutes = 10080
const fiveHoursMs = 5 * 60 * 60_000
const maxCycleWindowMs = fiveHoursMs + 5 * 60_000
const minCycleWindowMs = 60_000
const transientBackoffMs = 5 * 60_000
const warmConcurrency = 4
const fallbackModels = ["gpt-5.3-codex", "gpt-5.4"]

type WarmCycleState = {
  until: number
  warmedAt: number
}

export type AccountWarmingOptions = {
  now?: () => number
  concurrency?: number
}

function isCodexModelId(id: string) {
  if (id.includes("image") || id.endsWith("-pro")) return false
  if (id.includes("codex")) return true
  const match = id.match(/^gpt-(\d+)(?:\.(\d+))?/)
  if (!match) return false
  const major = Number(match[1])
  const minor = Number(match[2] ?? 0)
  return major > 5 || (major === 5 && minor >= 1)
}

function isCodexEndpoint(address: string, socket: boolean) {
  try {
    const url = new URL(address)
    const scheme = socket ? "wss:" : "https:"
    return url.origin === `${scheme}//chatgpt.com` && url.pathname === "/backend-api/codex/responses"
  } catch {
    return false
  }
}

async function runPool<T>(items: T[], limit: number, worker: (item: T) => Promise<void>) {
  let index = 0
  const workers = Array.from({ length: Math.min(limit, items.length) }, async () => {
    while (index < items.length) {
      const current = items[index++]
      await worker(current)
    }
  })
  await Promise.all(workers)
}

export async function setupAccountWarming(
  ctx: Plugin.Context,
  readings: Pick<AccountReadings, "invalidate" | "read" | "rotation" | "recoveryCandidates" | "recordWarm">,
  options: AccountWarmingOptions = {},
) {
  const now = options.now ?? (() => Date.now())
  const concurrency = Math.max(1, options.concurrency ?? warmConcurrency)
  const shutdown = new AbortController()
  let cycle: WarmCycleState | undefined
  let noAccounts = false
  let inFlight: Promise<void> | undefined

  async function activeCodexAccount(address: string, headers: Headers, socket: boolean) {
    if (!isCodexEndpoint(address, socket)) return { isCodex: false as const }
    const active = await ctx.integration.connection.active("openai").catch(() => undefined)
    if (active?.type !== "credential" || active.method !== "oauth") return { isCodex: true as const }
    const credential = await ctx.integration.connection.resolve(active).catch(() => undefined)
    if (credential?.type !== "oauth" || credential.methodID !== legacyMethod) return { isCodex: true as const }
    if (headers.get("authorization") !== `Bearer ${credential.access}`) return { isCodex: true as const }
    return { isCodex: true as const, activeID: active.id }
  }

  async function modelCandidates(triggerModelID: string | undefined, isCodex: boolean) {
    const candidates: string[] = []
    const add = (id: string | undefined) => {
      if (id && !candidates.includes(id)) candidates.push(id)
    }
    if (isCodex) add(triggerModelID)
    const listed = await ctx.model.list({ types: ["chat"] }).catch(() => undefined)
    const models = (listed?.data ?? []).filter(m =>
      m.providerID === "openai" && (!m.type || m.type === "chat") && isCodexModelId(m.id) && (m as { enabled?: boolean }).enabled !== false)
    const sorted = [...models].sort((a, b) => {
      const lightA = a.id.includes("mini") || a.id.includes("spark") ? 0 : 1
      const lightB = b.id.includes("mini") || b.id.includes("spark") ? 0 : 1
      return lightA - lightB
    })
    for (const model of sorted) add(model.id)
    for (const fallback of fallbackModels) add(fallback)
    return candidates
  }

  async function runCycle(triggerModelID: string | undefined, address: string, headers: Headers, socket: boolean) {
    const startTime = now()
    const stored = await ctx.storage.get(cycleStorageKey).catch(() => undefined) as WarmCycleState | undefined
    if (stored && Number.isFinite(stored.until) && Number.isFinite(stored.warmedAt)) cycle = stored
    const midCycle = cycle && startTime < cycle.until ? cycle : undefined
    const candidates = midCycle ? await readings.recoveryCandidates(midCycle.warmedAt, startTime) : undefined
    if (shutdown.signal.aborted || candidates?.size === 0) return

    const [{ isCodex, activeID }, integration] = await Promise.all([
      activeCodexAccount(address, headers, socket),
      ctx.integration.get({ integrationID: "openai" }).catch(() => undefined),
    ])
    if (!integration || shutdown.signal.aborted) return

    const accounts = integration.data.connections.filter(account =>
      account.type === "credential" && account.method === "oauth" && (!candidates || candidates.has(account.id)))
    const resets: number[] = []
    let warmedCount = 0
    let capCount = 0
    let models: Promise<string[]> | undefined
    const record = (id: string, result: Parameters<typeof readings.recordWarm>[2], reason?: string) =>
      readings.recordWarm(id, now(), result, reason).catch(() => {})

    await runPool(accounts, concurrency, async account => {
      if (shutdown.signal.aborted || account.type !== "credential") return
      const id = account.id
      if (account.status) return record(id, "skipped", "credential-unavailable")
      if (id === activeID && !midCycle) {
        resets.push(startTime + fiveHoursMs)
        return record(id, "active", "primary-request")
      }
      const resolved = await ctx.integration.connection.resolve(account).catch(() => undefined)
      const login = legacyLogin(resolved)
      const state = await readings.rotation(id, startTime, async () => login, "warming").catch(() => undefined)
      if (!state) return record(id, "skipped", "quota-unavailable")
      if (state.cooldown || state.windows.some(window => window.remaining === 0)) {
        capCount++
        return record(id, "blocked", state.reason ?? (state.cooldown ? "cooldown" : "quota-exhausted"))
      }
      const action = candidates?.get(id)
      if (action === "check") return
      if (id === activeID) return record(id, "active", "primary-request")
      if (!login) return record(id, "skipped", resolved ? "unsupported-login" : "credential-unavailable")
      if (action === "verify" || action === "final-check") {
        const usage = await readings.read(id, login, false, "manual").catch(() => undefined)
        const window = usage?.windows.find(w => w.minutes === 300)
        if (!usage || !window?.reset || !usage.included) return record(id, "unconfirmed", "quota-unavailable")
        // A full, unused window can report exactly observation time + five hours.
        if (window.reset > usage.observed && window.reset < usage.observed + fiveHoursMs - 60_000) {
          return record(id, "warmed", "countdown-confirmed")
        }
        if (action === "final-check" || window.remaining !== 100 ||
            Math.abs(window.reset - usage.observed - fiveHoursMs) > 60_000) {
          return record(id, "unconfirmed", "reset-unverified")
        }
      }
      const retry = action === "retry" || action === "verify"
      if (shutdown.signal.aborted) return
      models ??= modelCandidates(triggerModelID, isCodex)
      for (const model of await models) {
        if (shutdown.signal.aborted) return
        try {
          await warmAccount(login, model, shutdown.signal)
        } catch (error) {
          if (shutdown.signal.aborted) return
          if (error instanceof CodexWarmError) {
            if (error.isCap) {
              capCount++
              return record(id, "capped", "provider-limit")
            }
            if (error.status === 400) continue
            if (error.status >= 400 && error.status < 500) return record(id, "failed", `http-${error.status}`)
          }
          return record(id, "failed", retry ? "retry-failed" : "request-failed")
        }
        if (shutdown.signal.aborted) return
        warmedCount++
        await record(id, "pending", retry ? "retry-completed" : "reply-completed")
        readings.invalidate(id)
        // A recovered account must not extend the original cycle. Its next
        // normal dashboard refresh will pick up the new window.
        if (midCycle) return
        const usage = await readings.read(id, login, false).catch(() => undefined)
        const shortWindow = usage?.windows
          .filter(window => window.minutes < weeklyMinutes)
          .sort((a, b) => a.minutes - b.minutes)[0]
        const reset = shortWindow?.reset
        if (typeof reset === "number" && reset > startTime + minCycleWindowMs && reset <= startTime + maxCycleWindowMs) {
          resets.push(reset)
        }
        return
      }
      await record(id, "failed", "unsupported-model")
    })

    if (shutdown.signal.aborted || midCycle) return
    if (!accounts.length) {
      noAccounts = true
      return
    }
    const until = resets.length > 0
      ? Math.max(...resets)
      : warmedCount > 0 || capCount > 0 ? startTime + fiveHoursMs : startTime + transientBackoffMs
    cycle = { until, warmedAt: startTime }
    await ctx.storage.set(cycleStorageKey, cycle).catch(() => {})
  }

  function trigger(modelID: string | undefined, address: string, headers: Headers, socket: boolean) {
    if (shutdown.signal.aborted) return
    if (noAccounts || inFlight) return
    const task = runCycle(modelID, address, headers, socket)
      .catch(() => {})
      .finally(() => {
        if (inFlight === task) inFlight = undefined
      })
    inFlight = task
  }

  await ctx.session.hook("http.request", async event => {
    if (event.kind !== "primary") return
    trigger(event.model.id, event.request.url, event.request.headers, false)
  }, provider)

  await ctx.session.hook("experimental.ws.handshake", async event => {
    if (event.kind !== "primary") return
    trigger(event.model.id, event.url, new Headers(event.headers), true)
  }, provider)

  void (async () => {
    for await (const event of ctx.event.subscribe({ types: ["credential.updated"], signal: shutdown.signal })) {
      if (event.data.integrationID === "openai") {
        noAccounts = false
      }
    }
  })().catch(() => {})

  return Object.assign(() => shutdown.abort(), {
    idle: () => inFlight ?? Promise.resolve(),
  })
}
