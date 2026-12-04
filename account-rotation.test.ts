import assert from "node:assert/strict"
import { test } from "node:test"
import type { Plugin } from "@opencode/plugin"
import type { SessionHooks } from "@opencode/plugin/promise/session"
import { setupAccountRotation } from "./account-rotation.ts"

async function setup(send: (request: Request) => Promise<Response> = async () => new Response("ok")) {
  const accounts = ["first", "second"].map(id => ({ id, type: "credential", method: "oauth" }))
  let active = accounts[0]
  const storage = new Map()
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
          ({ type: "oauth", methodID: "chatgpt-token-sharing", access: account.id }),
      },
    },
    credential: {
      activate: ({ credentialID }: { credentialID: string }) => {
        active = accounts.find(account => account.id === credentialID)!
      },
    },
  } as unknown as Plugin.Context, send)

  const scope = {
    sessionID: "test-session",
    agent: "build",
    model: { providerID: "openai", id: "gpt-6.2-sol" },
    kind: "primary",
  } as const
  const request = async () => {
    const event = {
      ...scope,
      request: new Request("https://api.openai.com/v1/responses", { method: "POST", body: '{"input":"hi"}' }),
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
  return { request, fail, storage, hooks }
}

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
  assert.equal(result.responseBody, "ok")
  assert.equal(storage.get("quota/first")?.known, false)
  assert.equal((await request()).request.headers.get("authorization"), "Bearer second")
})

test("preserves HTTP cap rotation and stops when both accounts are capped", async () => {
  const body = JSON.stringify({ error: { type: "usage_limit_reached" } })
  const cap = () => new Response(body, { status: 429, headers: { "retry-after": "120" } })
  const { fail, request, storage } = await setup(async () => cap())

  const result = await fail(cap())
  assert.equal(result.status, 400)
  assert.match(result.responseBody, /No available ChatGPT account/)
  assert.equal(storage.get("quota/first")?.known, true)
  assert.equal(storage.get("quota/second")?.known, true)
  assert.equal((await request()).request.headers.get("authorization"), "Bearer second")
})

test("does not rotate on a generic HTTP 429", async () => {
  const { fail, request, storage } = await setup()
  const body = JSON.stringify({ error: { code: "rate_limit_exceeded" } })
  const result = await fail(new Response(body, { status: 429 }))
  assert.equal(result.status, 429)
  assert.equal(result.responseBody, body)
  assert.equal(storage.size, 0)
  assert.equal((await request()).request.headers.get("authorization"), "Bearer first")
})

test("recovers inside http.response before OpenCode rejects a streamed cap", async () => {
  const body = JSON.stringify({ type: "error", sequence_number: 3, error: {
    type: "invalid_request_error", code: "subscription_sharing_usage_limit_exceeded",
  } })
  const answer = 'data: {"type":"response.output_text.delta","delta":"Hello"}\n\n'
  const { fail } = await setup(async request => {
    assert.equal(request.headers.get("authorization"), "Bearer second")
    assert.equal(await request.text(), '{"input":"hi"}')
    return new Response(answer, { headers: { "content-type": "text/event-stream" } })
  })
  const result = await fail(new Response(`data: {"type":"response.created"}\n\ndata: ${body}\n\n`, {
    headers: { "content-type": "text/event-stream" },
  }))
  assert.equal(result.responseBody, answer)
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
    assert.equal(result.responseBody, "ok")
  })
}

test("delivers the first output without waiting for completion or replaying a later error", async () => {
  const { hooks, request, storage } = await setup(async () => assert.fail("must not replay partial output"))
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
  assert.equal(storage.size, 0)
})
