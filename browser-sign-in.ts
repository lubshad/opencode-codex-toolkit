import type { OpenCodeClient } from "@opencode/client"
import { handoff } from "./account-workflows"
import type { QuotaAccount } from "./quota-rpc"

type OAuth = OpenCodeClient["integration"]["oauth"]
type Status = Awaited<ReturnType<OAuth["status"]>>["data"]["status"]

type Reconnect = {
  account: QuotaAccount
  accounts: () => Promise<QuotaAccount[]>
  credential: OpenCodeClient["credential"]
}

async function finishReconnect({ account, accounts, credential }: Reconnect, label: string,
  cancelled: () => boolean, signal?: AbortSignal) {
  const rows = await accounts()
  if (cancelled()) throw new Error("Reconnect cancelled.")
  const old = rows.find(row => row.id === account.id)
  const candidates = rows.filter(row => row.label === label && row.id !== account.id)
  if (candidates.length !== 1) throw new Error("Cannot identify new credential.")
  const next = candidates[0]
  const options = { signal }
  if (!old || !account.identity || old.identity !== account.identity ||
      next.state !== "ready" || next.identity !== account.identity) {
    await credential.update({ credentialID: next.id, label: next.email || "Codex (browser)" }, options)
    return "Account added separately"
  }
  await handoff(credential, old, next.id, signal)
  return "Account reconnected"
}

export async function beginBrowserSignIn(oauth: OAuth, reconnect?: Reconnect, signal?: AbortSignal) {
  // OAuth status has no credential ID. Correlate only this attempt, never the active or first matching account.
  const label = reconnect ? "Codex " + Date.now() + "-" + Math.floor(Math.random() * 1e9) : undefined
  let message = "Account added"
  const { data } = await oauth.connect({ integrationID: "openai", methodID: "chatgpt-browser",
    ...(label ? { label } : {}) }, { signal })
  const attempt = { integrationID: "openai", attemptID: data.attemptID }
  let status: Status = "pending"
  let cancelled = false
  let checking: Promise<Status> | undefined
  let submitting: Promise<{ status: Status; redirectRejected: boolean }> | undefined

  function check() {
    if (cancelled || status !== "pending") return Promise.resolve(status)
    checking ??= oauth.status(attempt, { signal }).then(async ({ data }) => {
      if (data.status === "complete" && reconnect && label && !cancelled && !signal?.aborted) {
        message = await finishReconnect(reconnect, label, () => cancelled, signal).catch(() => "Signed in. Check accounts to finish reconnecting.")
      }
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
    message: () => message,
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
