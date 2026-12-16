import { Plugin } from "@opencode/plugin"
import { setupAccountRotation } from "./accounts/rotation"
import { setupAccountWarming } from "./accounts/warming"
import { setupQuotaStatus } from "./quota/status"
import { setupImageGeneration } from "./images/generation"
import { watchProfileRemoval } from "./accounts/profile-cleanup"
import { accountReadings } from "./accounts/readings"
import { setupQuotaMonitor } from "./quota/monitor"

export default Plugin.define({
  id: "opencode-codex-toolkit",
  async setup(ctx) {
    const readings = accountReadings(ctx.storage)
    const stopStatus = await setupQuotaStatus(ctx, readings)
    const stopMonitor = await setupQuotaMonitor(ctx, readings)
    await setupAccountRotation(ctx, readings)
    const stopWarming = await setupAccountWarming(ctx, readings)
    const stopImages = await setupImageGeneration(ctx)
    const stopCleanup = watchProfileRemoval(ctx, undefined, readings)
    return () => {
      stopMonitor()
      stopStatus()
      stopCleanup()
      stopWarming()
      stopImages()
    }
  },
})
