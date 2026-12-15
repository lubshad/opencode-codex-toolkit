import assert from "node:assert/strict"
import { test } from "node:test"
import { tokenPricing } from "./token-pricing"

test("pricing uses unrounded token counts and distinguishes missing, zero and sub-cent values", () => {
  const { cost } = tokenPricing("GPT-6.3 Astra")
  assert.equal(cost(1_415_000_000), "$4,980.80")
  assert.equal(cost(470_700_000), "$1,656.86")
  assert.equal(cost(null), "—")
  assert.equal(cost(0), "$0.00")
  assert.equal(cost(25), "<$0.01")
})

test("pricing respects service tiers and the end of promotional Sol Ultrafast pricing", () => {
  const million = 1_000_000
  assert.equal(tokenPricing("GPT-6.2 Sol").cost(million), "$0.88")
  assert.equal(tokenPricing("GPT-6.2 Sol Fast").cost(million), "$1.76")
  assert.equal(tokenPricing("GPT-6.2 Sol Ultrafast", "2027-02-28").cost(million), "$2.64")
  assert.equal(tokenPricing("GPT-6.2 Sol Ultrafast", "2027-03-01").cost(million), "$5.28")
  assert.equal(tokenPricing("unavailable").label, "GPT-6.3 Astra")
})
