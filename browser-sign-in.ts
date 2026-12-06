import type { OpenCodeClient } from "@opencode/client"

export async function beginBrowserSignIn(oauth: OpenCodeClient["integration"]["oauth"], label?: string, signal?: AbortSignal) {
  const { data } = await oauth.connect({ integrationID: "openai", methodID: "chatgpt-browser",
    ...(label ? { label: `${label} (browser)` } : {}) }, { signal })
  const attempt = { integrationID: "openai", attemptID: data.attemptID }
  let finished = false
  return {
    url: data.url,
    paste: data.paste,
    async status() {
      const { data } = await oauth.status(attempt, { signal })
      if (data.status !== "pending") finished = true
      return data.status
    },
    async submit(code: string) {
      await oauth.complete({ ...attempt, code: code.trim() }, { signal })
    },
    async cancel() {
      if (finished) return
      finished = true
      await oauth.cancel(attempt).catch(() => {})
    },
  }
}
