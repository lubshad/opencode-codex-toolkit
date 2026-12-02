import assert from "node:assert/strict"
import { test } from "node:test"
import { createRoot, createSignal } from "solid-js"
import { scheduleQuotaRefresh } from "./quota-refresh.ts"

test("checks pending sign-in every five seconds, then resumes normal refreshes", ({ mock }) => {
  mock.timers.enable({ apis: ["setInterval"] })
  let refreshes = 0
  const [authorizing, setAuthorizing] = createSignal(false)
  const dispose = createRoot(dispose => {
    scheduleQuotaRefresh(authorizing, () => { refreshes++ })
    return dispose
  })

  try {
    mock.timers.tick(30_000)
    assert.equal(refreshes, 1)
    setAuthorizing(true)
    mock.timers.tick(4_999)
    assert.equal(refreshes, 1)
    mock.timers.tick(1)
    assert.equal(refreshes, 2)
    mock.timers.tick(5_000)
    assert.equal(refreshes, 3)

    setAuthorizing(false)
    mock.timers.tick(29_999)
    assert.equal(refreshes, 3)
    mock.timers.tick(1)
    assert.equal(refreshes, 4)
  } finally {
    dispose()
  }
  mock.timers.tick(30_000)
  assert.equal(refreshes, 4)
})
