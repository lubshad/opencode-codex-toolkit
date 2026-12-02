import { Plugin } from "@opencode/plugin"
import { setupAccountRotation } from "./account-rotation"
import { setupQuotaStatus } from "./quota-status"
import { setupImageGeneration } from "./image-generation"
import { watchProfileRemoval } from "./profile-cleanup"

export default Plugin.define({
  id: "opencode-codex-toolkit",
  async setup(ctx) {
    await setupQuotaStatus(ctx)
    await setupAccountRotation(ctx)
    const stopImages = await setupImageGeneration(ctx)
    const stopCleanup = watchProfileRemoval(ctx)
    return () => {
      stopCleanup()
      stopImages()
    }
  },
})
