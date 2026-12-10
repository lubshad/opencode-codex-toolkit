import assert from "node:assert/strict"
import { test } from "node:test"
import { watchQuotaRuns } from "./quota-run-refresh"

function events() {
  const callbacks = new Map<string, (event: any) => void>()
  return {
    on(type: string, callback: (event: any) => void) {
      callbacks.set(type, callback)
      return () => { callbacks.delete(type) }
    },
    emit(type: string, sessionID = "one", providerID = "openai") {
      callbacks.get(type)?.({ data: { sessionID, model: { providerID } } })
    },
  }
}

test("a closed usage view refreshes during a long run at the server's remaining TTL, then stops", async ({ mock }) => {
  mock.timers.enable({ apis: ["setTimeout"] })
  let now = 1000
  mock.method(Date, "now", () => now)
  const advance = async (ms: number) => { now += ms; mock.timers.tick(ms); await Promise.resolve() }
  const data = events()
  let checks = 0
  const runs = watchQuotaRuns(data, async () => { checks++; runs.observed(5_000) }, id => id === "one")
  runs.observed(30_000)
  data.emit("session.step.started", "two")
  data.emit("session.step.started", "one", "other")
  await advance(20_000)
  data.emit("session.step.started")
  await advance(9_999)
  data.emit("session.step.started")
  assert.equal(checks, 0)
  await advance(1)
  assert.equal(checks, 1)
  await advance(5_000)
  assert.equal(checks, 2)
  data.emit("session.execution.interrupted")
  data.emit("session.idle")
  await advance(100_000)
  assert.equal(checks, 3)
  runs.dispose()
})

test("overlapping sessions share checks and a finish during a slow read queues a final check", async ({ mock }) => {
  mock.timers.enable({ apis: ["setTimeout"] })
  const data = events()
  let checks = 0
  let release!: () => void
  const runs = watchQuotaRuns(data, async () => {
    if (++checks === 1) await new Promise<void>(r => { release = r })
    runs.observed(15_000)
  })
  data.emit("session.step.started")
  data.emit("session.step.started", "two")
  mock.timers.tick(1)
  assert.equal(checks, 1)
  data.emit("session.execution.failed")
  mock.timers.tick(60_000)
  assert.equal(checks, 1)
  release()
  await new Promise(resolve => setImmediate(resolve))
  assert.equal(checks, 2)
  data.emit("session.execution.succeeded", "two")
  assert.equal(checks, 3)
  runs.dispose()
  mock.timers.tick(60_000)
  assert.equal(checks, 3)
})

test("disposing an active run cancels its timer with a browser-compatible receiver", ({ mock }) => {
  mock.timers.enable({ apis: ["setTimeout"] })
  const cancelTimer = globalThis.clearTimeout
  const cancel = mock.method(globalThis, "clearTimeout", function (this: unknown, timer: Parameters<typeof clearTimeout>[0]) {
    if (this !== undefined && this !== globalThis) throw new TypeError("Illegal invocation")
    cancelTimer(timer)
  })
  const data = events()
  let checks = 0
  const runs = watchQuotaRuns(data, async () => { checks++ })
  runs.observed(60_000)
  data.emit("session.step.started")

  runs.dispose()

  assert.equal(cancel.mock.callCount(), 1)
  mock.timers.tick(60_000)
  assert.equal(checks, 0)
})
