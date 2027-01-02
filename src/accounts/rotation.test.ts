import assert from "node:assert/strict"
import { test } from "node:test"
import type { Plugin } from "@opencode/plugin"
import type { SessionHooks } from "@opencode/plugin/promise/session"
import { setupAccountRotation } from "./rotation.ts"
import type { ResetWindow } from "../quota/rpc"
import { accountReadings } from "./readings"

async function setup(quota?: Record<string, ResetWindow[]>, methods: Record<string, string> = {}) {
  const ids = quota ? ["first", ...Object.keys(quota)] : ["first", "second"]
  const accounts = ids.map(id => ({ id, type: "credential", method: "oauth" }))
  let active = accounts[0]
  const storage = new Map()
  const reads = accountReadings({
    get: async key => storage.get(key),
    set: async (key, value) => { storage.set(key, value) },
    remove: async key => { storage.delete(key) },
  } as Plugin.Context["storage"])
  const hooks = {} as { [K in keyof SessionHooks]: (event: SessionHooks[K]) => Promise<void> }
  await setupAccountRotation({
    session: {
      hook: (name: string, callback: unknown) => Object.assign(hooks, { [name]: callback }),
      synthetic: () => {},
    },
    storage: {
      set: (key: string, value: unknown) => storage.set(key, value),
      get: (key: string) => storage.get(key),
    },
    integration: {
      get: () => ({ data: { connections: accounts } }),
      connection: {
        active: () => active,
        resolve: async (account: { id: string }) =>
          methods[account.id] === "unreadable" ? Promise.reject(Error("unreadable")) :
          ({ type: "oauth", methodID: methods[account.id] ?? "chatgpt-browser", access: account.id,
            metadata: { accountID: `ws-${account.id}` } }),
      },
    },
    credential: {
      activate: ({ credentialID }: { credentialID: string }) => {
        active = accounts.find(account => account.id === credentialID)!
      },
    },
  } as unknown as Plugin.Context, {
    ...reads,
    async rotation(id, now, resolve) {
      if (quota?.[id]) await resolve?.()
      const reading = await reads.rotation(id, now, storage.has(`quota/${id}`) ? resolve : undefined)
      return reading.cooldown || reading.windows.length ? reading : { windows: quota?.[id] ?? [] }
    },
  })

  const scope = {
    sessionID: "test-session",
    agent: "build",
    model: { providerID: "openai", id: "gpt-6.2-sol" },
    kind: "primary",
  } as const
  const request = async () => {
    const legacy = methods[active.id] !== "chatgpt-token-sharing"
    const url = legacy ? "https://chatgpt.com/backend-api/codex/responses" : "https://api.openai.com/v1/responses"
    const event = {
      ...scope,
      request: new Request(url, { method: "POST", body: '{"input":"hi"}',
        headers: legacy ? { authorization: `Bearer ${active.id}`, "chatgpt-account-id": active.id } : {} }),
    } as unknown as SessionHooks["http.request"]
    await hooks["http.request"](event)
    return event
  }
  const fail = async (response: Response) => {
    const event = { ...await request(), response }
    await hooks["http.response"](event)
    const responseBody = await event.response.text()
    return { status: event.response.status, responseBody }
  }
  const select = (id: string) => { active = accounts.find(account => account.id === id)! }
  return { request, fail, storage, hooks, select }
}

for (const transport of ["HTTP", "WebSocket"]) {
  test(`a late ${transport} cap records the original cooldown and retries on the eligible newer selection`, async () => {
    const { hooks, request, storage, select } = await setup({ second: [], third: [] })
    const original = await request()
    const cap = { type: "error", error: { code: "usage_limit_reached", resets_in_seconds: 120 } }
    if (transport === "HTTP") {
      select("third")
      const response = Response.json(cap, { status: 429 })
      const event = { ...original, response }
      await hooks["http.response"](event)
      assert.equal(event.response.status, 503)
    } else {
      const { request: req, ...scope } = original
      await hooks["experimental.ws.handshake"]({ ...scope, url: req.url.replace("https:", "wss:"), headers: Object.fromEntries(req.headers) })
      select("third")
      const frame = JSON.stringify(cap)
      const event = { ...scope, frame }
      await hooks["experimental.ws.receive"](event)
      assert.equal(JSON.parse(event.frame).status, 503)
    }
    assert.deepEqual([...storage.keys()], ["last-use/first", "quota/first"])
    assert.equal(storage.get("quota/first").known, true)
    assert.equal((await request()).request.headers.get("authorization"), "Bearer third")
  })
}

test("a late cap leaves an incompatible newer selection alone", async () => {
  const { hooks, request, select, storage } = await setup({ second: [], third: [] }, { third: "chatgpt-token-sharing" })
  const original = await request()
  select("third")
  const response = Response.json({ error: { code: "usage_limit_reached" } }, { status: 429 })
  const event = { ...original, response }
  await hooks["http.response"](event)
  assert.equal(event.response, response)
  assert.deepEqual([...storage.keys()], ["last-use/first", "quota/first"])
  assert.equal((await request()).request.url, "https://api.openai.com/v1/responses")
})

test("rebuilds the browser request for the next workspace", async () => {
  const { fail, request, hooks } = await setup()
  const cap = () => Response.json({ error: { code: "usage_limit_reached" } }, { status: 429 })
  const result = await fail(cap())
  assert.equal(result.status, 503)
  const original = await request()
  const retry: SessionHooks["retry"] = { ...original, attempt: 2,
    error: { type: "api", message: JSON.parse(result.responseBody).error.message }, decision: { retry: false } }
  await hooks.retry(retry)
  assert.deepEqual(retry.decision, { retry: true, delay: 0 })
  const next = await request()
  assert.equal(next.request.headers.get("authorization"), "Bearer second")
  assert.equal(next.request.headers.get("chatgpt-account-id"), "second")
  const ok = { ...next, response: new Response("one reply") }
  await hooks["http.response"](ok)
  assert.equal(await ok.response.text(), "one reply")
  assert.equal((await fail(cap())).status, 400, "the account on cooldown cannot be selected again")
})

test("does not switch to an unmigrated account", async () => {
  const { fail } = await setup(undefined, { second: "chatgpt-token-sharing" })
  assert.equal((await fail(Response.json({ error: { code: "usage_limit_reached" } }, { status: 429 }))).status, 400)
})

test("rotates on early WebSocket caps and 401s but ignores errors after tool work", async () => {
  await check({ type: "error", error: { code: "usage_limit_reached" } })
  await check({ type: "error", status: 401 })
})

async function check(cap: object) {
  const { hooks, request, storage } = await setup()
  const { request: original, ...scope } = await request()
  const handshake = { ...scope, url: original.url.replace("https:", "wss:"), headers: Object.fromEntries(original.headers) }
  const receive = async (payload: object) => {
    const event = { ...scope, frame: JSON.stringify(payload) }
    await hooks["experimental.ws.receive"](event)
    return JSON.parse(event.frame)
  }
  await hooks["experimental.ws.handshake"](handshake)
  await receive({ type: "response.output_item.added", item: { type: "function_call" } })
  assert.deepEqual(await receive(cap), cap)
  assert.deepEqual([...storage.keys()], ["last-use/first"])
  await hooks["experimental.ws.handshake"](handshake)
  await receive({ type: "response.created" })
  assert.equal((await receive(cap)).status, 503)
  assert.equal((await request()).request.headers.get("authorization"), "Bearer second")
}

test("both in-flight WebSocket requests retry when one rotates the capped account", async () => {
  const { hooks, request } = await setup()
  const { request: original, ...scope } = await request()
  const url = original.url.replace("https:", "wss:")
  const headers = Object.fromEntries(original.headers)
  const other = { ...scope, sessionID: "other-session" as typeof scope.sessionID }
  await hooks["experimental.ws.handshake"]({ ...scope, url, headers })
  await hooks["experimental.ws.handshake"]({ ...other, url, headers })

  const frame = JSON.stringify({ type: "error", error: {
    code: "usage_limit_reached", message: "The usage limit has been reached",
  } })
  const failures = [{ ...scope, frame }, { ...other, frame }]
  await Promise.all(failures.map(event => hooks["experimental.ws.receive"](event)))

  for (const failure of failures) {
    const { error } = JSON.parse(failure.frame)
    const retry: SessionHooks["retry"] = { ...failure, attempt: 2,
      error: { type: "provider.internal", message: error.message, response: { body: failure.frame } },
      decision: { retry: false } }
    await hooks.retry(retry)
    assert.deepEqual(retry.decision, { retry: true, delay: 0 }, `retry ${failure.sessionID} on the new account`)
  }
  assert.equal((await request()).request.headers.get("authorization"), "Bearer second")
})

test("rotates and rebinds the retry after an HTTP 200 streamed usage cap", async () => {
  const { fail, request, storage } = await setup()
  const code = "subscription_sharing_usage_limit_exceeded"
  const cap = { type: "error", sequence_number: 1, error: { code, type: code, message: "Usage cap" } }
  const data = `data: ${JSON.stringify(cap)}\r\n\r\n`
  const chunks = [data.slice(0, 40), data.slice(40, -1), data.slice(-1)]
  const stream = new ReadableStream({
    start(controller) {
      for (const chunk of chunks) controller.enqueue(new TextEncoder().encode(chunk))
      controller.close()
    },
  })
  const result = await fail(new Response(stream, { headers: { "content-type": "text/event-stream" } }))
  assert.equal(result.status, 503)
  assert.equal(storage.get("quota/first")?.known, false)
  assert.equal((await request()).request.headers.get("authorization"), "Bearer second")
})

test("preserves HTTP cap rotation and stops when both accounts are capped", async () => {
  const body = JSON.stringify({ error: { type: "usage_limit_reached" } })
  const cap = () => new Response(body, { status: 429, headers: { "retry-after": "120" } })
  const { fail, request, storage } = await setup()

  assert.equal((await fail(cap())).status, 503)
  const result = await fail(cap())
  assert.equal(result.status, 400)
  assert.match(result.responseBody, /No available ChatGPT account/)
  assert.equal(storage.get("quota/first")?.known, true)
  assert.equal(storage.get("quota/second")?.known, true)
  assert.equal((await request()).request.headers.get("authorization"), "Bearer second")
})

const window = (remaining: number, hours: number | null): ResetWindow => ({
  minutes: 300, remaining, reset: hours === null ? null : Date.now() + hours * 3_600_000,
  observed: Date.now(), source: "Codex CLI",
})

const timedWindow = (remaining: number, hour: number, minute: number, second: number): ResetWindow => ({
  ...window(remaining, null), reset: new Date(2030, 0, 10, hour, minute, second).getTime(),
})
const weekly = (remaining: number, hour: number, minute: number, second: number): ResetWindow => ({
  ...timedWindow(remaining, hour, minute, second), minutes: 10080,
})

for (const { name, second, third, expected } of [
  { name: "weekly headroom within the same local hour", second: [window(100, 2), weekly(49, 8, 0, 6)], third: [window(100, 2), weekly(84, 8, 59, 59)], expected: "third" },
  { name: "connection order for equal weekly headroom within an hour", second: [weekly(84, 8, 0, 10)], third: [weekly(84, 8, 0, 9)], expected: "second" },
  { name: "the earlier weekly hour across a minute boundary", second: [weekly(84, 9, 0, 0)], third: [weekly(49, 8, 59, 59)], expected: "third" },
  { name: "higher five-hour headroom within the same minute", second: [timedWindow(49, 8, 0, 1)], third: [timedWindow(84, 8, 0, 59)], expected: "third" },
  { name: "the earlier five-hour reset minute", second: [timedWindow(84, 8, 1, 0)], third: [timedWindow(49, 8, 0, 59)], expected: "third" },
  { name: "earliest reset even when weekly quota is lower", second: [timedWindow(99, 7, 0, 0), weekly(70, 12, 0, 0)], third: [timedWindow(70, 8, 0, 0)], expected: "second" },
  { name: "weekly reset first when it comes before the five-hour reset", second: [timedWindow(50, 9, 0, 0)], third: [timedWindow(40, 10, 0, 0), weekly(90, 8, 0, 0)], expected: "third" },
  { name: "the other reset before its percentage", second: [timedWindow(50, 7, 0, 0), weekly(90, 10, 0, 0)], third: [timedWindow(50, 7, 0, 0), weekly(60, 9, 0, 0)], expected: "third" },
  { name: "healthy headroom across both windows", second: [timedWindow(100, 7, 0, 0), weekly(9, 10, 0, 0)], third: [timedWindow(10, 8, 0, 0)], expected: "third" },
  { name: "healthy headroom over an imminent reset", second: [window(1, 1)], third: [window(90, 72)], expected: "third" },
  { name: "more headroom when reset times are unknown", second: [window(70, null)], third: [window(90, null)], expected: "third" },
  { name: "an unlinked fallback over an exhausted account", second: [window(0, 1)], third: [], expected: "third" },
  { name: "the existing order when no readings are available", second: [], third: [], expected: "second" },
]) {
  test(`prioritizes ${name}`, async () => {
    const { fail, request } = await setup({ second, third })
    const cap = new Response(JSON.stringify({ error: { code: "usage_limit_reached" } }), { status: 429 })
    assert.equal((await fail(cap)).status, 503)
    assert.equal((await request()).request.headers.get("authorization"), `Bearer ${expected}`)
  })
}

for (const scenario of ["lower", "missing", "stale", "mismatched", "equal", "previous month only"]) {
  test(`breaks quota ties with cached monthly usage: ${scenario}`, async () => {
    const windows = [timedWindow(100, 7, 0, 0), weekly(84, 8, 0, 0)]
    const { fail, request, storage } = await setup({ second: windows, third: windows })
    const today = new Date().toLocaleDateString("sv-SE")
    storage.set("last-use/third", { accountID: "ws-third", at: Date.now() })
    storage.set("history/second", { accountID: "ws-second", updated: today, days: { [today]: 50 } })
    if (scenario !== "missing") storage.set("history/third", {
      accountID: scenario === "mismatched" ? "other" : "ws-third",
      updated: scenario === "stale" ? "2000-01-01" : today,
      days: { "2000-01-01": 100, ...(scenario === "previous month only" ? {} : { [today]: scenario === "equal" ? 50 : 10 }) },
    })
    const cap = new Response(JSON.stringify({ error: { code: "usage_limit_reached" } }), { status: 429 })
    assert.equal((await fail(cap)).status, 503)
    assert.equal((await request()).request.headers.get("authorization"), scenario === "lower" ? "Bearer third" : "Bearer second")
  })
}

for (const scenario of ["equal totals", "missing history", "never used", "different workspace"]) {
  test(`least recently used wins with ${scenario}`, async ({ mock }) => {
    const { fail, request, select, storage } = await setup({ second: [], third: [] })
    let now = Date.now()
    mock.method(Date, "now", () => now)
    const today = new Date(now).toLocaleDateString("sv-SE")
    if (scenario === "equal totals") {
      for (const id of ["second", "third"]) {
        storage.set(`history/${id}`, { accountID: `ws-${id}`, updated: today, days: { [today]: 50 } })
      }
    }
    if (scenario !== "never used") {
      select("third")
      await request()
    }
    now += 1000
    select("second")
    await request()
    if (scenario === "different workspace") storage.set("last-use/third", { accountID: "other", at: now + 1000 })
    select("first")
    await fail(Response.json({ error: { code: "usage_limit_reached" } }, { status: 429 }))
    assert.equal((await request()).request.headers.get("authorization"), "Bearer third")
  })
}

for (const first of ["chatgpt-browser", "unreadable"]) {
  test(`a plain 401 switches from ${first} without recording a cap or looping`, async () => {
    const { fail, request, storage, hooks } = await setup(undefined, { first })
    const denied = () => new Response(null, { status: 401 })
    const result = await fail(denied())
    assert.equal(result.status, 503)
    const next = await request()
    assert.equal(next.request.headers.get("authorization"), "Bearer second")
    const retry: SessionHooks["retry"] = { ...next, attempt: 1,
      error: { type: "api", message: JSON.parse(result.responseBody).error.message }, decision: { retry: false } }
    await hooks.retry(retry)
    assert.deepEqual(retry.decision, { retry: true, delay: 0 })
    const end = await fail(denied())
    assert.equal(end.status, 400)
    assert.match(end.responseBody, /reconnect/i)
    assert.ok([...storage.keys()].every(key => !key.startsWith("quota/")))
  })
}

test("rotates on a streamed startup 401", async () => {
  const { fail } = await setup()
  assert.equal((await fail(new Response('data: {"type":"error","status":401}\n\n',
    { headers: { "content-type": "text/event-stream" } }))).status, 503)
})

test("does not rotate a mismatched bearer or aborted request on 401", async () => {
  const { request, hooks } = await setup()
  for (const aborted of [false, true]) {
    const original = await request()
    const controller = new AbortController()
    const req = new Request(original.request, { signal: controller.signal })
    if (!aborted) req.headers.set("authorization", "Bearer other")
    const event = { ...original, request: req, response: new Response(null, { status: 401 }) }
    await hooks["http.request"](event)
    if (aborted) controller.abort()
    await hooks["http.response"](event)
    assert.equal(event.response.status, 401)
    assert.equal((await request()).request.headers.get("authorization"), "Bearer first")
  }
})

test("does not rotate on a generic HTTP 429", async () => {
  const { fail, request, storage } = await setup()
  const body = JSON.stringify({ error: { code: "rate_limit_exceeded" } })
  const result = await fail(new Response(body, { status: 429 }))
  assert.equal(result.status, 429)
  assert.equal(result.responseBody, body)
  assert.deepEqual([...storage.keys()], ["last-use/first"])
  assert.equal((await request()).request.headers.get("authorization"), "Bearer first")
})

for (const contentType of [undefined, "text/event-stream"]) {
  test(`rotates past response.metadata with content-type ${contentType ?? "absent"}`, async () => {
    const { fail } = await setup()
    const events = [
      { type: "response.created" }, { type: "response.in_progress" }, { type: "response.metadata" },
      { type: "error", sequence_number: 3, error: { code: "subscription_sharing_usage_limit_exceeded" } },
    ]
    const bytes = new TextEncoder().encode(events.map(event => `data: ${JSON.stringify(event)}\n\n`).join(""))
    const result = await fail(new Response(bytes, { headers: contentType ? { "content-type": contentType } : {} }))
    assert.equal(result.status, 503)
  })
}

test("delivers the first output without waiting for completion or replaying a later error", async () => {
  const { hooks, request, storage } = await setup()
  const output = 'data: {"type":"response.output_text.delta","delta":"Hi"}\n\n'
  const cap = 'data: {"type":"error","error":{"code":"usage_limit_reached"}}\n\n'
  let source!: ReadableStreamDefaultController<Uint8Array>
  const response = new Response(new ReadableStream<Uint8Array>({
    start(controller) {
      source = controller
      source.enqueue(new TextEncoder().encode(output))
    },
  }), { headers: { "content-type": "text/event-stream" } })
  const event = { ...await request(), response }
  await hooks["http.response"](event)
  const reader = event.response.body!.getReader()
  assert.equal(new TextDecoder().decode((await reader.read()).value), output)
  source.enqueue(new TextEncoder().encode(cap))
  source.close()
  assert.equal(new TextDecoder().decode((await reader.read()).value), cap)
  assert.deepEqual([...storage.keys()], ["last-use/first"])
})

test("rotation respects a provider denial and selects an early recovery on the next due check", async ({ mock }) => {
  const { storage, fail, request } = await setup()
  let now = 1_800_000_000_000
  mock.method(Date, "now", () => now)
  const until = now + 86400_000
  storage.set("quota/second", { known: true, until })
  const cap = () => Response.json({ error: { code: "usage_limit_reached", resets_in_seconds: 3600 } }, { status: 429 })
  let checks = 0
  mock.method(globalThis, "fetch", async () => {
    checks++
    return Response.json({
      account_id: "ws-second", email: "second@example.org",
      rate_limit: {
        allowed: checks > 1, limit_reached: checks === 1,
        primary_window: { limit_window_seconds: 18000, used_percent: 0 },
        secondary_window: { limit_window_seconds: 604800, used_percent: 0 },
      },
    })
  })
  assert.equal((await fail(cap())).status, 400, "positive windows alone cannot override a provider denial")
  assert.equal(storage.get("quota/second").until, until)
  now += 15 * 60_000 - 1
  assert.equal((await fail(cap())).status, 400)
  assert.equal(checks, 1)
  now++
  assert.equal((await fail(cap())).status, 503)
  assert.equal(checks, 2)
  assert.equal(storage.has("quota/second"), false)
  assert.equal((await request()).request.headers.get("authorization"), "Bearer second")
})
