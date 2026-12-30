import assert from "node:assert/strict"
import { test } from "node:test"
import type { Plugin } from "@opencode/plugin"
import type { SessionHooks } from "@opencode/plugin/promise/session"
import { accountReadings } from "./readings"
import { setupAccountWarming } from "./warming"
import { warmAccount } from "../auth/legacy-codex"

type AccountSpec = {
  id: string
  methodID?: string
  status?: unknown
}

function sseCompleted() {
  return new Response(
    "event: response.created\ndata: {\"type\":\"response.created\"}\n\n" +
    'event: response.completed\ndata: {"type":"response.completed","response":{"status":"completed","output":[{"type":"message","role":"assistant","content":[{"type":"output_text","text":"OK."}]}]}}\n\n',
    { status: 200, headers: { "content-type": "text/event-stream" } },
  )
}

test("silent hi rejects missing or unfinished replies even on HTTP 200", async ({ mock }) => {
  let body: string | null = null
  mock.method(globalThis, "fetch", async () => new Response(body))
  for (body of [null, "", "data: [DONE]\n\n", 'data: {"type":"response.created"}\n\n',
    'data: {"type":"response.incomplete"}\n\n', 'data: {"type":"response.completed"}\n\n',
    'data: {"type":"response.completed","response":{"status":"completed","output":[]}}\n\n',
    "x".repeat(256 * 1024)]) {
    await assert.rejects(warmAccount({ access: "fixture", accountID: "fixture" }, "test"))
  }
})

test("verify legacy warm records without sending a duplicate request to a running window", async ({ mock }) => {
  const now = 1_800_000_000_000
  mock.method(Date, "now", () => now)
  const start = now - 600_000
  const legacy = { at: start, result: "warmed", lastWarmedAt: start }
  const storage = new Map<string, unknown>([
    ["warm-cycle", { warmedAt: start, until: start + 18_000_000 }],
    ["warm/b", legacy], ["warm/c", legacy],
  ])
  const calls: string[] = []
  mock.method(globalThis, "fetch", async (url: string, init: RequestInit) => {
    const id = new Headers(init.headers).get("authorization")!.slice(-1)
    if (url.endsWith("/responses")) {
      calls.push(id)
      return sseCompleted()
    }
    return providerQuota(id, true, (id === "b" ? start : now) + 18_000_000)
  })
  const h = await createHarness({ accounts: ["a", "b", "c"].map(id => ({ id })), activeID: "a", storage, now: () => now })
  await h.sendHttp()
  await h.sendWs()
  assert.deepEqual(calls, ["c"])
  assert.equal((storage.get("warm/b") as any).reason, "countdown-confirmed")
  assert.equal((storage.get("warm/c") as any).reason, "retry-completed")
  h.stop()
})

test("retry only unconfirmed accounts once on a later primary request, including after restart", async ({ mock }) => {
  let now = 1_800_000_000_000
  mock.method(Date, "now", () => now)
  const start = now
  const storage = new Map<string, unknown>()
  const options = { accounts: ["a", "b", "c", "d"].map(id => ({ id })), activeID: "a", storage, now: () => now }
  const calls: string[] = []
  mock.method(globalThis, "fetch", async (url: string, init: RequestInit) => {
    const id = new Headers(init.headers).get("authorization")!.slice(-1)
    if (url.endsWith("/responses")) {
      calls.push(id)
      return id === "b" ? new Response("") : sseCompleted()
    }
    return providerQuota(id, true, (id === "c" ? start : now) + 18_000_000)
  })
  const first = await createHarness(options)
  await first.sendHttp()
  assert.equal((storage.get("warm/b") as any).result, "failed")
  assert.equal((storage.get("warm/d") as any).result, "pending")
  first.stop()
  const h = await createHarness(options)
  now += 299_000
  await h.sendHttp()
  assert.equal(calls.length, 3)
  now += 1000
  await Promise.all([h.sendWs(), h.sendHttp()])
  assert.deepEqual(calls.sort(), ["b", "b", "c", "d", "d"])
  assert.equal((storage.get("warm/c") as any).result, "warmed")
  now += 300_000
  await h.sendHttp()
  assert.equal((storage.get("warm/d") as any).result, "unconfirmed")
  now += 300_000
  await h.sendWs()
  assert.equal(calls.length, 5)
  h.stop()
})

async function createHarness(options: {
  accounts: AccountSpec[]
  activeID?: string
  now?: () => number
  storage?: Map<string, unknown>
  models?: { id: string; type?: string; enabled?: boolean }[]
}) {
  const storage = options.storage ?? new Map<string, unknown>()
  const accounts = options.accounts.map(item => ({
    id: item.id,
    type: "credential",
    method: "oauth",
    ...(item.status ? { status: item.status } : {}),
  }))
  const methodMap = new Map(options.accounts.map(item => [item.id, item.methodID ?? "chatgpt-browser"]))
  const store = {
    scan: async ({ prefix }: { prefix: string }) => ({
      entries: [...storage].filter(([key]) => key.startsWith(prefix)).map(([key, value]) => ({ key, value })),
    }),
    get: async (key: string) => storage.get(key),
    set: async (key: string, value: unknown) => { storage.set(key, value) },
    remove: async (key: string) => { storage.delete(key) },
  }
  const reads = accountReadings(store as Plugin.Context["storage"], options.now)
  let activeID = options.activeID
  let activateCalls = 0
  let recordCapCalls = 0
  const hooks = {} as { [K in keyof SessionHooks]: (event: SessionHooks[K]) => Promise<void> }
  const subscribers: Array<(event: { data: { integrationID: string } }) => void> = []

  const ctx = {
    session: {
      hook: (name: string, callback: unknown) => Object.assign(hooks, { [name]: callback }),
    },
    storage: store,
    integration: {
      get: async () => ({ data: { connections: accounts } }),
      connection: {
        active: async () => accounts.find(account => account.id === activeID),
        resolve: async (account: { id: string }) => ({
          type: "oauth",
          methodID: methodMap.get(account.id) ?? "chatgpt-browser",
          access: `token-${account.id}`,
          metadata: { accountID: `ws-${account.id}` },
        }),
      },
    },
    credential: {
      activate: async () => { activateCalls++ },
    },
    model: {
      list: async () => ({ data: (options.models ?? [{ id: "gpt-5.4" }, { id: "gpt-5.1-codex-mini" }])
        .map(model => ({ providerID: "openai", ...model })) }),
    },
    event: {
      subscribe: ({ signal }: { signal?: AbortSignal } = {}) => ({
        async *[Symbol.asyncIterator]() {
          while (!signal?.aborted) {
            const event = await new Promise<{ data: { integrationID: string } } | undefined>(resolve => {
              const onAbort = () => resolve(undefined)
              signal?.addEventListener("abort", onAbort, { once: true })
              subscribers.push(ev => {
                signal?.removeEventListener("abort", onAbort)
                resolve(ev)
              })
            })
            if (!event) return
            yield event
          }
        },
      }),
    },
  } as unknown as Plugin.Context

  const wrappedReadings = {
    ...reads,
    recordCap: async (id: string, ts: number, reset?: number) => {
      recordCapCalls++
      return reads.recordCap(id, ts, reset)
    },
  }

  const stop = await setupAccountWarming(ctx, wrappedReadings, { now: options.now })

  async function sendHttp(kind: "primary" | "title" = "primary", codex = true, model = "gpt-5.4") {
    const url = codex ? "https://chatgpt.com/backend-api/codex/responses" : "https://api.openai.com/v1/responses"
    const headers: Record<string, string> = activeID ? { authorization: `Bearer token-${activeID}` } : {}
    await hooks["http.request"]({
      sessionID: "s1",
      agent: "build",
      model: { providerID: "openai", id: model },
      kind,
      request: new Request(url, { method: "POST", headers, body: "{}" }),
    } as unknown as SessionHooks["http.request"])
    await stop.idle()
  }

  async function sendWs(kind: "primary" | "title" = "primary", model = "gpt-5.4") {
    await hooks["experimental.ws.handshake"]({
      sessionID: "s1",
      agent: "build",
      model: { providerID: "openai", id: model },
      kind,
      url: "wss://chatgpt.com/backend-api/codex/responses",
      headers: activeID ? { authorization: `Bearer token-${activeID}` } : {},
    } as unknown as SessionHooks["experimental.ws.handshake"])
    await stop.idle()
  }

  return {
    stop,
    storage,
    accounts,
    methodMap,
    reads,
    sendHttp,
    sendWs,
    setActive: (id?: string) => { activeID = id },
    emitCredentialUpdate: () => { for (const fn of subscribers.splice(0)) fn({ data: { integrationID: "openai" } }) },
    counts: () => ({ activateCalls, recordCapCalls }),
  }
}

test("warms all non-active accounts together on the first primary OpenAI request and syncs on max 5h reset", async ({ mock }) => {
  let now = 1_000_000_000_000
  const warmed: Array<{ auth: string | null; model: string }> = []
  mock.method(globalThis, "fetch", async (input: string | URL, init?: RequestInit) => {
    const url = String(input)
    const headers = new Headers(init?.headers)
    const auth = headers.get("authorization")
    if (url.endsWith("/codex/responses")) {
      const body = JSON.parse(String(init?.body))
      warmed.push({ auth, model: body.model })
      assert.equal(body.store, false)
      assert.equal(body.stream, true)
      assert.equal(body.max_output_tokens, undefined)
      return sseCompleted()
    }
    if (url.endsWith("/wham/usage")) {
      const id = auth?.replace("Bearer token-", "")
      const resetSec = id === "b" ? Math.floor((now + 5 * 3600_000 + 4_000) / 1000) : Math.floor((now + 5 * 3600_000 + 1_000) / 1000)
      return Response.json({
        email: `${id}@example.org`,
        account_id: `ws-${id}`,
        rate_limit: {
          primary_window: { limit_window_seconds: 18_000, used_percent: 1, reset_at: resetSec },
          secondary_window: { limit_window_seconds: 604_800, used_percent: 5, reset_at: Math.floor((now + 7 * 86_400_000) / 1000) },
        },
      })
    }
    throw new Error(`Unexpected fetch: ${url}`)
  })

  const storage = new Map<string, unknown>()
  const h = await createHarness({
    accounts: [{ id: "a" }, { id: "b" }, { id: "c" }],
    activeID: "a",
    now: () => now,
    storage,
  })

  // Non-primary title requests do not trigger warming.
  await h.sendHttp("title")
  assert.equal(warmed.length, 0)

  // First primary OpenAI request warms b and c in parallel without duplicating a.
  await h.sendHttp("primary")
  assert.deepEqual(warmed.map(w => w.auth).sort(), ["Bearer token-b", "Bearer token-c"])
  assert.equal(warmed[0].model, "gpt-5.4")
  assert.equal(h.counts().activateCalls, 0)
  assert.equal(h.counts().recordCapCalls, 0)

  const expectedUntil = Math.floor((now + 5 * 3600_000 + 4_000) / 1000) * 1000
  assert.deepEqual(storage.get("warm-cycle"), { until: expectedUntil, warmedAt: now })

  // Rotating or sending more messages before expectedUntil does zero warm calls.
  now += 2 * 3600_000
  h.setActive("b")
  await h.sendWs("primary")
  assert.equal(warmed.length, 2)

  // Simulated restart before reset still respects persisted warm-cycle.
  h.stop()
  const h2 = await createHarness({
    accounts: [{ id: "a" }, { id: "b" }, { id: "c" }],
    activeID: "b",
    now: () => now,
    storage,
  })
  await h2.sendHttp("primary")
  assert.equal(warmed.length, 2)

  // Once expectedUntil is reached, next primary OpenAI request warms all non-active accounts together again.
  now = expectedUntil
  await h2.sendWs("primary")
  assert.equal(warmed.length, 4)
  assert.deepEqual(warmed.slice(2).map(w => w.auth).sort(), ["Bearer token-a", "Bearer token-c"])
  h2.stop()
})

test("skips ineligible/cooldown accounts and silently continues when one account hits a cap", async ({ mock }) => {
  let now = 2_000_000_000_000
  const warmed: string[] = []
  mock.method(globalThis, "fetch", async (input: string | URL, init?: RequestInit) => {
    const url = String(input)
    const auth = new Headers(init?.headers).get("authorization") ?? ""
    if (url.endsWith("/codex/responses")) {
      warmed.push(auth)
      if (auth === "Bearer token-capped") {
        return Response.json({ error: { code: "usage_limit_reached", resets_in_seconds: 3600 } }, { status: 429 })
      }
      return sseCompleted()
    }
    if (url.endsWith("/wham/usage")) {
      const id = auth.replace("Bearer token-", "")
      return Response.json({
        email: `${id}@example.org`,
        account_id: `ws-${id}`,
        rate_limit: { primary_window: { limit_window_seconds: 18_000, used_percent: 1, reset_at: Math.floor((now + 5 * 3600_000) / 1000) } },
      })
    }
    throw new Error(`Unexpected fetch: ${url}`)
  })

  const storage = new Map<string, unknown>()
  storage.set("quota/cooling", { until: now + 60_000, known: true })
  const h = await createHarness({
    accounts: [
      { id: "active", methodID: "chatgpt-token-sharing" },
      { id: "legacy-other", methodID: "chatgpt-token-sharing" },
      { id: "broken", status: { message: "reconnect" } },
      { id: "cooling" },
      { id: "capped" },
      { id: "healthy" },
    ],
    activeID: "active",
    now: () => now,
    storage,
  })

  await h.sendHttp("primary", false)
  assert.deepEqual(warmed.sort(), ["Bearer token-capped", "Bearer token-healthy"])
  assert.equal(h.counts().recordCapCalls, 0)
  assert.equal(h.counts().activateCalls, 0)
  assert.equal((storage.get("warm-cycle") as { until: number }).until, now + 5 * 3600_000)
  h.stop()
})

test("retries with fallback model on HTTP 400 and uses 5-minute backoff when all attempts fail transiently", async ({ mock }) => {
  let now = 3_000_000_000_000
  const attempts: string[] = []
  let failAll = true
  mock.method(globalThis, "fetch", async (input: string | URL, init?: RequestInit) => {
    const url = String(input)
    if (url.endsWith("/codex/responses")) {
      const body = JSON.parse(String(init?.body))
      attempts.push(body.model)
      if (failAll) return new Response("bad gateway", { status: 502 })
      if (body.model === "gpt-5.1-codex-mini") return new Response("unsupported", { status: 400 })
      return sseCompleted()
    }
    if (url.endsWith("/wham/usage")) {
      return Response.json({
        email: "only@example.org",
        account_id: "ws-only",
        rate_limit: { primary_window: { limit_window_seconds: 18_000, used_percent: 1 } },
      })
    }
    throw new Error(`Unexpected fetch: ${url}`)
  })

  const storage = new Map<string, unknown>()
  const h = await createHarness({
    accounts: [{ id: "only" }],
    activeID: undefined,
    now: () => now,
    storage,
  })

  await h.sendHttp("primary", false)
  assert.deepEqual(attempts, ["gpt-5.1-codex-mini"])
  assert.equal((storage.get("warm-cycle") as { until: number }).until, now + 5 * 60_000)

  now += 5 * 60_000
  failAll = false
  await h.sendHttp("primary", false)
  assert.deepEqual(attempts, ["gpt-5.1-codex-mini", "gpt-5.1-codex-mini", "gpt-5.4"])
  assert.equal((storage.get("warm-cycle") as { until: number }).until, now + 5 * 3600_000)
  h.stop()
})

test("rechecks when an account is added after starting with zero eligible accounts", async ({ mock }) => {
  let now = 4_000_000_000_000
  const warmed: string[] = []
  mock.method(globalThis, "fetch", async (input: string | URL, init?: RequestInit) => {
    const url = String(input)
    if (url.endsWith("/codex/responses")) {
      warmed.push(new Headers(init?.headers).get("authorization") ?? "")
      return sseCompleted()
    }
    if (url.endsWith("/wham/usage")) {
      return Response.json({
        email: "added@example.org",
        account_id: "ws-added",
        rate_limit: { primary_window: { limit_window_seconds: 18_000, used_percent: 1 } },
      })
    }
    throw new Error(`Unexpected fetch: ${url}`)
  })

  const h = await createHarness({
    accounts: [],
    now: () => now,
  })

  await h.sendHttp("primary", false)
  assert.equal(warmed.length, 0)
  assert.equal(h.storage.get("warm-cycle"), undefined)

  h.accounts.push({ id: "added", type: "credential", method: "oauth" })
  h.methodMap.set("added", "chatgpt-browser")
  h.emitCredentialUpdate()
  await new Promise(resolve => setTimeout(resolve, 0))

  await h.sendHttp("primary", false)
  assert.deepEqual(warmed, ["Bearer token-added"])
  h.stop()
})

const interval = 15 * 60_000
function providerQuota(id: string, allowed: boolean, reset: number) {
  return Response.json({
    email: `${id}@example.org`, account_id: `ws-${id}`,
    rate_limit: {
      allowed, limit_reached: !allowed,
      primary_window: { limit_window_seconds: 18_000, used_percent: 0, reset_at: reset / 1000 },
      secondary_window: { limit_window_seconds: 604_800, used_percent: allowed ? 0 : 100, reset_at: reset / 1000 },
    },
  })
}

test("a persisted mid-cycle block backs off across restarts, then warms only the recovered account", async ({ mock }) => {
  let now = 1_800_000_000_000
  mock.method(Date, "now", () => now)
  const cycle = { warmedAt: now - 60_000, until: now + 5 * 3600_000 }
  const storage = new Map<string, unknown>([
    ["warm-cycle", cycle], ["quota/b", { until: now + 86400_000, known: true }],
  ])
  const calls: string[] = []
  const newReset = now + 2 * 86400_000
  mock.method(globalThis, "fetch", async (url: string, init: RequestInit) => {
    const auth = new Headers(init.headers).get("authorization")
    calls.push(`${url.split("/").pop()} ${auth}`)
    if (url.endsWith("/responses")) return sseCompleted()
    if (calls.length === 1) throw Error("offline")
    return providerQuota("b", calls.length > 2, newReset)
  })
  const options = { accounts: [{ id: "a" }, { id: "b" }, { id: "c" }], activeID: "a", now: () => now, storage }
  const first = await createHarness(options)
  await first.sendHttp("title")
  assert.deepEqual(calls, [])
  await first.sendHttp()
  assert.deepEqual(calls, ["usage Bearer token-b"])
  assert.deepEqual(storage.get("warm/b"), { at: now, result: "blocked", reason: "quota-unavailable" })
  assert.equal((storage.get("quota/b") as any).until, cycle.warmedAt + 60_000 + 86400_000)
  first.stop()
  const h = await createHarness(options)
  now += interval - 1
  await h.sendWs()
  assert.equal(calls.length, 1)
  now++
  await h.sendHttp()
  assert.equal((storage.get("quota/b") as any).until, newReset)
  now += interval
  await Promise.all([h.sendWs(), h.sendHttp()])
  await h.sendWs()
  assert.deepEqual(calls, [...Array(3).fill("usage Bearer token-b"), "responses Bearer token-b"])
  assert.equal(storage.has("quota/b"), false)
  assert.deepEqual(storage.get("warm-cycle"), cycle)
  assert.equal((storage.get("warm/b") as any).result, "pending")
  assert.equal((storage.get("warm/b") as any).lastWarmedAt, undefined)
  h.stop()
  const next = await createHarness(options)
  await next.sendHttp()
  assert.equal(calls.length, 4)
  next.stop()
})

test("a fresh menu reading clears the cooldown and survives restart without an extra quota request", async ({ mock }) => {
  let now = 1_800_000_000_000
  mock.method(Date, "now", () => now)
  const storage = new Map<string, unknown>([["warm-cycle", { warmedAt: now - 1000, until: now + 3600_000 }]])
  const options = { accounts: [{ id: "a" }, { id: "b" }], activeID: "a", now: () => now, storage }
  const h = await createHarness(options)
  let checks = 0, warms = 0
  mock.method(globalThis, "fetch", async (url: string) => {
    if (url.endsWith("/responses")) { warms++; return sseCompleted() }
    checks++
    return providerQuota("b", true, now + 3600_000)
  })
  const login = { accountID: "ws-b", access: "token-b" }
  await h.reads.read("b", login, false)
  await h.reads.recordCap("b", now, now + 86400_000)
  await h.sendHttp()
  assert.equal(checks, 1)
  assert.equal(warms, 0)
  now += 1000
  await h.reads.read("b", login, false)
  assert.equal(checks, 2, "pre-cap cache must be invalidated")
  assert.equal(storage.has("quota/b"), false)
  h.stop()
  const restarted = await createHarness(options)
  await restarted.sendHttp()
  assert.equal(warms, 1)
  assert.equal(checks, 2)
  restarted.stop()
})

test("rechecking a previously warmed account restores rotation without a second warm", async ({ mock }) => {
  let now = 1_800_000_000_000
  const reset = now + 5 * 3600_000
  mock.method(Date, "now", () => now)
  const requests: string[] = []
  mock.method(globalThis, "fetch", async (url: string) => {
    requests.push(url.split("/").pop()!)
    return url.endsWith("/responses") ? sseCompleted() : providerQuota("b", true, reset)
  })
  const h = await createHarness({ accounts: [{ id: "a" }, { id: "b" }], activeID: "a", now: () => now })
  await h.sendHttp()
  const cycle = h.storage.get("warm-cycle")
  now += 300_000
  await h.sendHttp()
  assert.equal((h.storage.get("warm/b") as any).result, "warmed")
  requests.length = 0
  await h.reads.recordCap("b", now, now + 86400_000)
  now += interval
  await h.sendWs()
  await h.sendHttp()
  assert.deepEqual(requests, ["usage"])
  assert.equal(h.storage.has("quota/b"), false)
  assert.deepEqual(h.storage.get("warm-cycle"), cycle)
  h.stop()
})

test("an exhausted weekly window stays blocked and redemption queues only that account", async ({ mock }) => {
  let now = 1_800_000_000_000
  mock.method(Date, "now", () => now)
  const storage = new Map<string, unknown>([["warm-cycle", { warmedAt: now - 1000, until: now + 3600_000 }]])
  const requests: string[] = []
  mock.method(globalThis, "fetch", async (url: string) => {
    requests.push(url.split("/").pop()!)
    return url.endsWith("/responses") ? sseCompleted() : providerQuota("b", false, now + 86400_000)
  })
  const h = await createHarness({ storage, accounts: [{ id: "a" }, { id: "b" }], activeID: "a", now: () => now })
  await h.reads.read("b", { accountID: "ws-b", access: "token-b" }, false)
  await h.sendHttp()
  now += interval
  await h.sendHttp()
  assert.deepEqual(requests, ["usage", "usage"])
  assert.equal((storage.get("warm/b") as any).result, "blocked")
  await h.reads.redeem("b", async () => "reset")
  await h.sendWs()
  await h.sendHttp()
  assert.deepEqual(requests, ["usage", "usage", "responses"])
  h.stop()
})
