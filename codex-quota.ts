import { execFile, spawn } from "node:child_process"
import { mkdir } from "node:fs/promises"
import { join } from "node:path"
import { createInterface } from "node:readline"
import type { ResetWindow, SignInMethod, SignInPrompt } from "./quota-rpc"
import { profilesDirectory, profileName, profileUsers } from "./profile-cleanup"

export type ProfileReading = { identity: string; description: string; windows: ResetWindow[]; unavailable: boolean; resetCredits: number | null }

export function isCodexAvailable() {
  return new Promise<boolean>(resolve => {
    execFile("codex", ["--version"], { timeout: 3000, windowsHide: true }, error => {
      resolve(error?.code !== "ENOENT")
    })
  })
}

export async function withProfile<T>(credentialID: string, timeoutMs: number, run: (server: {
  call(method: string, params: object): Promise<any>
  waitForLogin(id: string): Promise<void>
  nextEvent(): Promise<any>
  home: string
}) => Promise<T>, signal?: AbortSignal) {
  const profile = profileName(credentialID)
  const home = join(profilesDirectory, profile)
  const removal = new AbortController()
  const users = profileUsers.get(profile) ?? new Set<AbortController>()
  users.add(removal)
  profileUsers.set(profile, users)
  signal = signal ? AbortSignal.any([signal, removal.signal]) : removal.signal
  const env: NodeJS.ProcessEnv = { ...process.env, CODEX_HOME: home }
  for (const key of ["OPENAI_API_KEY", "CODEX_API_KEY", "CODEX_ACCESS_TOKEN", "CODEX_AUTH_JSON"]) delete env[key]
  const child = spawn("codex", ["-c", 'cli_auth_credentials_store="file"', "app-server"], {
    cwd: home, env, stdio: ["pipe", "pipe", "ignore"],
  })
  const closed = new Promise<void>(resolve => child.once("close", () => resolve()))
  const lines = createInterface({ input: child.stdout })
  const replies = lines[Symbol.asyncIterator]()
  child.on("error", () => lines.close())
  child.stdin.on("error", () => lines.close())
  const timer = setTimeout(() => child.kill("SIGKILL"), timeoutMs)
  const abort = () => { child.kill("SIGKILL") }
  signal?.addEventListener("abort", abort, { once: true })
  if (signal?.aborted) abort()
  const events: any[] = []
  let id = 0
  async function receive() {
    const line = await replies.next()
    if (line.done) throw new Error("Codex app-server closed")
    return JSON.parse(line.value)
  }
  async function call(method: string, params: object) {
    child.stdin.write(JSON.stringify({ id: ++id, method, params }) + "\n")
    for (;;) {
      const message = await receive()
      if (message.id !== id) {
        if (["item/completed", "turn/completed", "account/login/completed"].includes(message.method)) events.push(message)
        continue
      }
      if (message.error) throw new Error(`Codex ${method} failed: ${message.error.message}`)
      return message.result
    }
  }
  async function waitForLogin(loginId: string) {
    for (;;) {
      const message = await nextEvent()
      if (message.method !== "account/login/completed" || message.params?.loginId !== loginId) continue
      if (!message.params.success) throw new Error("Codex sign-in did not complete")
      return
    }
  }
  const nextEvent = () => events.length ? Promise.resolve(events.shift()) : receive()
  try {
    await call("initialize", { clientInfo: { name: "opencode-codex-toolkit", version: "1" } })
    child.stdin.write('{"method":"initialized"}\n')
    return await run({ call, waitForLogin, nextEvent, home })
  } finally {
    lines.close()
    child.kill("SIGKILL")
    await closed
    users.delete(removal)
    if (!users.size) profileUsers.delete(profile)
    clearTimeout(timer)
    signal?.removeEventListener("abort", abort)
  }
}

export async function loginProfile(id: string, method: SignInMethod, ready: (prompt: SignInPrompt) => void, signal: AbortSignal) {
  signal.throwIfAborted()
  await mkdir(join(profilesDirectory, profileName(id)), { recursive: true, mode: 0o700 })
  signal.throwIfAborted()
  const browser = method === "browser"
  return withProfile(id, (browser ? 5 : 15) * 60_000, async server => {
    const login = await server.call("account/login/start", { type: browser ? "chatgpt" : "chatgptDeviceCode" })
    const url = new URL(browser ? login.authUrl : login.verificationUrl)
    if (url.protocol !== "https:" || url.username || url.password || !login.loginId ||
      (!browser && (typeof login.userCode !== "string" || !login.userCode))) throw new Error("Invalid Codex sign-in prompt")
    signal.throwIfAborted()
    ready(browser ? { method, url: url.href } : { method, url: url.href, code: login.userCode })
    await server.waitForLogin(login.loginId)
  }, signal)
}

async function snapshot(server: { call(method: string, params: object): Promise<any> }): Promise<ProfileReading | null> {
    const { account, workspaceRouting } = await server.call("account/read", {})
    if (account?.type !== "chatgpt" || !account.email) return null
    const windows: ResetWindow[] = []
    let accountID = workspaceRouting?.chatgptAccountId ?? ""
    let unavailable = false
    let resetCredits: number | null = null
    try {
      const result = await server.call("account/rateLimits/read", {})
      const count = result.rateLimitResetCredits?.availableCount
      if (Number.isSafeInteger(count) && count >= 0) resetCredits = count
      accountID ||= result.accountId ?? ""
      const limits = result.rateLimitsByLimitId?.codex ?? result.rateLimits
      if (!limits?.limitId || limits.limitId === "codex") {
        for (const limit of [limits?.primary, limits?.secondary]) {
          if (!Number.isSafeInteger(limit?.windowDurationMins) || limit.windowDurationMins <= 0) continue
          windows.push({ minutes: limit.windowDurationMins, observed: Date.now(), source: "Codex CLI",
            remaining: Number.isFinite(limit.usedPercent) ? Math.max(0, Math.min(100, 100 - limit.usedPercent)) : null,
            reset: Number.isSafeInteger(limit.resetsAt) && limit.resetsAt > 0 ? limit.resetsAt * 1000 : null })
        }
      }
    } catch { unavailable = true }
    const description = [account.email, account.workspaceName, account.planType].filter(Boolean).join(" · ")
    const identity = JSON.stringify([account.email.toLowerCase(), accountID || account.workspaceName || ""])
    return { identity, description, windows, unavailable, resetCredits }
}

export function readProfile(id: string) {
  return withProfile(id, 15_000, snapshot)
}

export function consumeResetCredit(id: string, identity: string, idempotencyKey: string) {
  return withProfile(id, 30_000, async server => {
    const profile = await snapshot(server)
    if (!profile || profile.identity !== identity) throw new Error("The linked Codex account changed.")
    if (profile.resetCredits === 0) return "noCredit"
    if (profile.resetCredits === null) throw new Error("Reset credit count unavailable.")
    const result = await server.call("account/rateLimitResetCredit/consume", { idempotencyKey })
    return result.outcome
  })
}
