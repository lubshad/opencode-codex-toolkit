import assert from "node:assert/strict"
import { test } from "node:test"
import { createRoot, createSignal } from "solid-js"
import { pollQuotaSignIn } from "./quota-refresh.ts"

test("polls every five seconds only while sign-in is pending", ({ mock }) => {
  mock.timers.enable({ apis: ["setInterval"] })
  let refreshes = 0
  const [authorizing, setAuthorizing] = createSignal(false)
  const dispose = createRoot(dispose => {
    pollQuotaSignIn(authorizing, () => { refreshes++ })
    return dispose
  })

  try {
    mock.timers.tick(30_000)
    assert.equal(refreshes, 0)
    setAuthorizing(true)
    mock.timers.tick(4_999)
    assert.equal(refreshes, 0)
    mock.timers.tick(1)
    assert.equal(refreshes, 1)
    mock.timers.tick(5_000)
    assert.equal(refreshes, 2)

    setAuthorizing(false)
    mock.timers.tick(30_000)
    assert.equal(refreshes, 2)
    setAuthorizing(true)
  } finally {
    dispose()
  }
  mock.timers.tick(30_000)
  assert.equal(refreshes, 2)
})
