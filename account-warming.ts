import type { Plugin } from "@opencode/plugin"
import type { AccountReadings } from "./account-readings"
import { CodexWarmError, legacyLogin, legacyMethod, warmAccount } from "./legacy-codex"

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
  readings: Pick<AccountReadings, "invalidate" | "read" | "rotation">,
  options: AccountWarmingOptions = {},
) {
  const now = options.now ?? (() => Date.now())
  const concurrency = Math.max(1, options.concurrency ?? warmConcurrency)
  const shutdown = new AbortController()
  let cycleUntil: number | undefined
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
    const listed = await ctx.model.list({ providerID: "openai" }).catch(() => undefined)
    const models = (listed?.data ?? []).filter(m =>
      (!m.type || m.type === "chat") && isCodexModelId(m.id) && (m as { enabled?: boolean }).enabled !== false)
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
    if (cycleUntil === undefined) {
      const stored = await ctx.storage.get(cycleStorageKey).catch(() => undefined) as Partial<WarmCycleState> | undefined
      if (typeof stored?.until === "number" && Number.isFinite(stored.until)) {
        cycleUntil = stored.until
      }
    }
    if (cycleUntil !== undefined && startTime < cycleUntil) return
    if (shutdown.signal.aborted) return

    const [{ isCodex, activeID }, integration] = await Promise.all([
      activeCodexAccount(address, headers, socket),
      ctx.integration.get({ integrationID: "openai" }).catch(() => undefined),
    ])
    if (!integration || shutdown.signal.aborted) return

    const candidates = await modelCandidates(triggerModelID, isCodex)
    if (!candidates.length || shutdown.signal.aborted) return

    type Account = Extract<typeof integration.data.connections[number], { type: "credential" }>
    const targets: { account: Account; login: NonNullable<ReturnType<typeof legacyLogin>> }[] = []
    let hasActiveCodex = false

    for (const account of integration.data.connections) {
      if (account.type !== "credential" || account.method !== "oauth" || account.status) continue
      if (account.id === activeID) {
        hasActiveCodex = true
        continue
      }
      const { cooldown } = await readings.rotation(account.id, startTime).catch(() => ({ cooldown: undefined }))
      if (cooldown && cooldown.until > startTime) continue
      const resolved = await ctx.integration.connection.resolve(account).catch(() => undefined)
      const login = legacyLogin(resolved)
      if (!login) continue
      targets.push({ account, login })
    }

    if (!hasActiveCodex && targets.length === 0) {
      cycleUntil = Infinity
      return
    }

    const resets: number[] = []
    let warmedCount = 0
    let capCount = 0

    await runPool(targets, concurrency, async ({ account, login }) => {
      if (shutdown.signal.aborted) return
      let warmed = false
      for (const model of candidates) {
        try {
          await warmAccount(login, model, shutdown.signal)
          warmed = true
          break
        } catch (error) {
          if (shutdown.signal.aborted) return
          if (error instanceof CodexWarmError && error.isCap) {
            capCount++
            return
          }
          if (error instanceof CodexWarmError && error.status === 400) continue
          return
        }
      }
      if (!warmed || shutdown.signal.aborted) return
      warmedCount++
      readings.invalidate(account.id)
      const usage = await readings.read(account.id, login, false).catch(() => undefined)
      const shortWindow = usage?.windows
        .filter(window => window.minutes < weeklyMinutes)
        .sort((a, b) => a.minutes - b.minutes)[0]
      const reset = shortWindow?.reset
      if (typeof reset === "number" && reset > startTime + minCycleWindowMs && reset <= startTime + maxCycleWindowMs) {
        resets.push(reset)
      }
    })

    if (shutdown.signal.aborted) return

    if (hasActiveCodex) resets.push(startTime + fiveHoursMs)
    const until = resets.length > 0
      ? Math.max(...resets)
      : (warmedCount > 0 || capCount > 0)
          ? startTime + fiveHoursMs
          : startTime + transientBackoffMs

    cycleUntil = until
    await ctx.storage.set(cycleStorageKey, { until, warmedAt: startTime } satisfies WarmCycleState).catch(() => {})
  }

  function trigger(modelID: string | undefined, address: string, headers: Headers, socket: boolean) {
    if (shutdown.signal.aborted) return
    const currentTime = now()
    if (cycleUntil !== undefined && currentTime < cycleUntil) return
    if (inFlight) return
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
      if (event.data.integrationID === "openai" && cycleUntil === Infinity) {
        cycleUntil = undefined
      }
    }
  })().catch(() => {})

  return Object.assign(() => shutdown.abort(), {
    idle: () => inFlight ?? Promise.resolve(),
  })
}
