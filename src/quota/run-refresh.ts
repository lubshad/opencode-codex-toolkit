import type { Plugin } from "@opencode/plugin/tui"
import { quotaPolling } from "../../rune/quota-refresh.js"

export function watchQuotaRuns(data: Pick<Plugin.Context["data"], "on">, refresh: () => Promise<void>,
  accepts: (session: string) => boolean = () => true) {
  const runs = quotaPolling(refresh, {
    now: () => Date.now(),
    schedule: (fn, ms) => setTimeout(fn, ms),
    cancel: timer => clearTimeout(timer),
  })
  const finish = ({ data: { sessionID } }: { data: { sessionID: string } }) => { void runs.finish(sessionID) }
  const stops = [
    data.on("session.step.started", ({ data: step }) => {
      if (step.model.providerID === "openai" && accepts(step.sessionID)) runs.start(step.sessionID)
    }),
    data.on("session.execution.succeeded", finish),
    data.on("session.execution.failed", finish),
    data.on("session.execution.interrupted", finish),
    data.on("session.idle", finish),
  ]
  return {
    observed: runs.observed,
    dispose() {
      runs.dispose()
      for (const stop of stops) stop()
    },
  }
}
