import { Plugin } from "@opencode/plugin"
import { setupAccountRotation } from "./account-rotation"
import { cachedQuotaWindows, setupQuotaStatus } from "./quota-status"
import { setupImageGeneration } from "./image-generation"
import { watchProfileRemoval } from "./profile-cleanup"

export default Plugin.define({
  id: "opencode-codex-toolkit",
  async setup(ctx) {
    await setupQuotaStatus(ctx)
    await setupAccountRotation(ctx, (id, now) => cachedQuotaWindows(ctx, id, now))
    const stopImages = await setupImageGeneration(ctx)
    const stopCleanup = watchProfileRemoval(ctx)
    return () => {
      stopCleanup()
      stopImages()
    }
  },
})
