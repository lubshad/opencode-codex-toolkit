import type { OpenCodeClient } from "@opencode/client"

type OAuth = OpenCodeClient["integration"]["oauth"]
type Status = Awaited<ReturnType<OAuth["status"]>>["data"]["status"]

export async function beginBrowserSignIn(oauth: OAuth, label?: string, signal?: AbortSignal) {
  const { data } = await oauth.connect({ integrationID: "openai", methodID: "chatgpt-browser",
    ...(label ? { label: `${label} (browser)` } : {}) }, { signal })
  const attempt = { integrationID: "openai", attemptID: data.attemptID }
  let status: Status = "pending"
  let cancelled = false
  let checking: Promise<Status> | undefined
  let submitting: Promise<{ status: Status; redirectRejected: boolean }> | undefined

  function check() {
    if (cancelled || status !== "pending") return Promise.resolve(status)
    checking ??= oauth.status(attempt, { signal }).then(({ data }) => {
      status = data.status
      return status
    }).finally(() => { checking = undefined })
    return checking
  }

  async function complete(code: string) {
    await checking?.catch(() => {})
    let redirectRejected = false
    if (status === "pending" && !cancelled) {
      signal?.throwIfAborted()
      try {
        await oauth.complete({ ...attempt, code: code.trim() }, { signal })
      } catch {
        signal?.throwIfAborted()
        redirectRejected = true
      }
    }
    // A lost submit reply can still mean that the server completed the sign-in.
    return { status: await check(), redirectRejected }
  }
  return {
    url: data.url,
    paste: data.paste,
    status() {
      return submitting ? submitting.then(result => result.status) : check()
    },
    submit(code: string) {
      submitting ??= complete(code).finally(() => { submitting = undefined })
      return submitting
    },
    watch(onStatus: (status: Status) => void, onError?: () => void) {
      let stopped = false
      let timer: ReturnType<typeof setTimeout>
      const active = () => !stopped && !cancelled && !signal?.aborted && status === "pending"
      async function tick() {
        if (!active()) return
        try {
          const result = await (submitting ? submitting.then(value => value.status) : check())
          if (!stopped && !cancelled && !signal?.aborted) onStatus(result)
        } catch {
          if (active()) onError?.()
        }
        if (active()) timer = setTimeout(tick, 2_000)
      }
      if (active()) timer = setTimeout(tick, 2_000)
      return () => { stopped = true; clearTimeout(timer) }
    },
    async cancel() {
      if (cancelled) return
      cancelled = true
      if (status === "pending") await oauth.cancel(attempt).catch(() => {})
    },
  }
}
