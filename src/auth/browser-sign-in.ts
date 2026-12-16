import type { OpenCodeClient } from "@opencode/client"
import { handoff } from "../accounts/workflows"
import type { MatchPlan, MatchRequest, QuotaAccount, ReconnectPlan, ReconnectRequest } from "../quota/rpc"

type OAuth = OpenCodeClient["integration"]["oauth"]
type Status = Awaited<ReturnType<OAuth["status"]>>["data"]["status"]

type SignInTarget = {
  account?: QuotaAccount
  match: (request: MatchRequest) => Promise<MatchPlan>
  plan: (request: ReconnectRequest) => Promise<ReconnectPlan>
  credential: OpenCodeClient["credential"]
}

async function finishSignIn({ account, plan, match, credential }: SignInTarget, label: string,
  cancelled: () => boolean, signal?: AbortSignal) {
  if (!account) {
    const result = await match({ attemptLabel: label })
    if (cancelled() || signal?.aborted || !result.newID || result.oldID === result.newID) throw new Error("Invalid sign-in attempt.")
    if (result.oldID) {
      await handoff(credential, { id: result.oldID, label: result.label, active: !!result.activate }, result.newID, signal)
      return "Account updated"
    }
    await credential.update({ credentialID: result.newID, label: result.label }, { signal })
    return "Account added"
  }
  const result = await plan({ id: account.id, identity: account.identity, attemptLabel: label })
  if (cancelled() || signal?.aborted || !result.newID || result.newID === account.id) throw new Error("Invalid reconnect attempt.")
  if (!result.replace) {
    await credential.update({ credentialID: result.newID, label: result.label }, { signal })
    return "Account added separately"
  }
  await handoff(credential, { id: account.id, label: result.label, active: result.activate }, result.newID, signal)
  return "Account reconnected"
}

export async function beginBrowserSignIn(oauth: OAuth, target?: SignInTarget, signal?: AbortSignal) {
  // OAuth status has no credential ID. Correlate only this attempt, never the active or first matching account.
  const label = target ? "Codex " + Date.now() + "-" + Math.floor(Math.random() * 1e9) : undefined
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
      if (data.status === "complete" && target && label && !cancelled && !signal?.aborted) {
        message = await finishSignIn(target, label, () => cancelled, signal).catch(() => "Signed in. Check saved accounts to finish setup.")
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
