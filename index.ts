import { Plugin } from "@opencode/plugin"
import { setupAccountRotation } from "./account-rotation"
import { setupAccountWarming } from "./account-warming"
import { setupQuotaStatus } from "./quota-status"
import { setupImageGeneration } from "./image-generation"
import { watchProfileRemoval } from "./profile-cleanup"
import { accountReadings } from "./account-readings"

export default Plugin.define({
  id: "opencode-codex-toolkit",
  async setup(ctx) {
    const readings = accountReadings(ctx.storage)
    await setupQuotaStatus(ctx, readings)
    await setupAccountRotation(ctx, readings)
    const stopWarming = await setupAccountWarming(ctx, readings)
    const stopImages = await setupImageGeneration(ctx)
    const stopCleanup = watchProfileRemoval(ctx, undefined, readings)
    return () => {
      stopCleanup()
      stopWarming()
      stopImages()
    }
  },
})
