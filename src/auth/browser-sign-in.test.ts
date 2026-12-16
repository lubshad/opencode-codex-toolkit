import assert from "node:assert/strict"
import { test } from "node:test"
import { beginBrowserSignIn } from "./browser-sign-in"

type OAuth = Parameters<typeof beginBrowserSignIn>[0]

test("an ambiguous redirect reply is resolved by checking the same sign-in attempt", async () => {
  const calls: string[] = []
  const attempt = await beginBrowserSignIn({
    connect: async () => ({ data: { attemptID: "fixture", url: "https://example.test", paste: true } }),
    complete: async ({ code }: { code: string }) => { calls.push(code); throw new Error("Lost reply") },
    status: async () => { calls.push("status"); return { data: { status: "complete" } } },
    cancel: async () => { calls.push("cancel") },
  } as unknown as OAuth)
  const submitted = attempt.submit(" redirect ")
  assert.equal(await attempt.status(), "complete")
  assert.equal((await submitted).status, "complete")
  await attempt.cancel()
  assert.deepEqual(calls, ["redirect", "status"])
})

test("the sign-in poll stops after the prompt is dismissed, even with a pending read", async ({ mock }) => {
  mock.timers.enable({ apis: ["setTimeout"] })
  const reply = Promise.withResolvers<{ data: { status: string } }>()
  const poll = Promise.withResolvers<void>()
  let updates = 0
  let cancels = 0
  const attempt = await beginBrowserSignIn({
    connect: async () => ({ data: { attemptID: "fixture", url: "https://example.test" } }),
    status: () => { poll.resolve(); return reply.promise },
    cancel: async () => { cancels++ },
  } as unknown as OAuth)
  const stop = attempt.watch(() => { updates++ })
  mock.timers.tick(2_000)
  await poll.promise
  stop()
  await attempt.cancel()
  reply.resolve({ data: { status: "complete" } })
  await reply.promise
  assert.equal(updates, 0)
  assert.equal(cancels, 1)
})
