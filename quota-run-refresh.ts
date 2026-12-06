import type { Plugin } from "@opencode/plugin/tui"

// One timer per mounted client, not per tool call, step, or concurrent session.
export function watchQuotaRuns(data: Pick<Plugin.Context["data"], "on">, refresh: () => Promise<void>,
  accepts: (session: string) => boolean = () => true) {
  const running = new Set<string>()
  let timer: ReturnType<typeof setTimeout> | undefined
  let due = 0
  let pending = false
  let finalQueued = false
  let disposed = false

  function schedule() {
    clearTimeout(timer)
    if (!disposed && !pending && running.size) timer = setTimeout(check, Math.max(0, due - Date.now()))
  }
  async function check() {
    if (disposed || pending) return
    pending = true
    clearTimeout(timer)
    // Also bounds retries on network failure or when talking to an older server.
    due = Date.now() + 60_000
    try { await refresh() } catch { /* Keep the last reading. */ }
    finally {
      pending = false
      if (finalQueued && !disposed) { finalQueued = false; void check() }
      else schedule()
    }
  }
  function finish(e: { data: { sessionID: string } }) {
    if (!running.delete(e.data.sessionID)) return
    if (pending) finalQueued = true
    else void check()
  }
  const stops = [
    data.on("session.step.started", ({ data: step }) => {
      if (step.model.providerID !== "openai" || !accepts(step.sessionID) || running.has(step.sessionID)) return
      running.add(step.sessionID)
      schedule()
    }),
    data.on("session.execution.succeeded", finish),
    data.on("session.execution.failed", finish),
    data.on("session.execution.interrupted", finish),
    data.on("session.idle", finish),
  ]
  return {
    observed(ms = 60_000) {
      due = Date.now() + ms
      schedule()
    },
    dispose() {
      disposed = true
      clearTimeout(timer)
      for (const stop of stops) stop()
      running.clear()
    },
  }
}
