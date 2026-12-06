import type { Plugin } from "@opencode/plugin/tui"
import { spawn } from "node:child_process"
import { redeemResetCredit, replaceSignIn } from "./account-operations"
import { join } from "node:path"
import { browseBackup } from "./tui-file-picker"
import { beginBrowserSignIn } from "./browser-sign-in"
import { checkTransferTransport, exportBackup, importBackup, readBackup } from "./account-transfer-client"
import { quotaRpc, type QuotaAccount } from "./quota-rpc"

function openBrowser(url: string) {
  if (!["https:", "http:"].includes(new URL(url).protocol)) return
  const command = process.platform === "darwin" ? "open" : process.platform === "win32" ? "rundll32" : "xdg-open"
  const proc = spawn(command, process.platform === "win32" ? ["url.dll,FileProtocolHandler", url] : [url],
    { stdio: "ignore", detached: true })
  proc.on("error", () => {}) // The URL remains available for headless terminals.
  proc.unref()
}

async function signIn(ctx: Plugin.Context, signal: AbortSignal, account?: QuotaAccount) {
  const attempt = await beginBrowserSignIn(ctx.client.integration.oauth, account?.label, signal)
  let complete = false
  try {
    signal.throwIfAborted()
    openBrowser(attempt.url)
    while (!signal.aborted) {
      let watching = true
      const watch = async () => {
        try {
          const state = await attempt.status()
          if (!watching || signal.aborted) return
          if (state !== "pending") {
            complete = state === "complete"
            ctx.ui.dialog.clear()
            if (!complete) ctx.ui.toast.show({ message: "Sign-in did not complete.", variant: "error" })
            return
          }
        } catch { /* Manual status checks are still available. */ }
        if (watching && !signal.aborted) timer = setTimeout(watch, 2000)
      }
      let timer = setTimeout(watch, 2000)
      let code: string | undefined
      try {
        code = await ctx.ui.dialog.prompt({
          title: account ? `Reconnect ${account.label}` : "Add Codex account",
          description: `Sign in with your browser:\n${attempt.url}\n\nWaiting for authorization.${attempt.paste ? " For remote sign-in, paste the full redirect URL." : ""}`,
          placeholder: attempt.paste ? "Redirect URL (optional)" : "Enter to check sign-in",
        })
      } finally { watching = false; clearTimeout(timer) }
      if (complete) return "Account connected."
      if (code === undefined || signal.aborted) return
      if (attempt.paste && code.trim()) {
        try { await attempt.submit(code) } catch {
          if (signal.aborted) return
          const status = await attempt.status()
          if (status === "complete") return "Account connected."
          if (status !== "pending") throw new Error("Sign-in did not complete.")
          ctx.ui.toast.show({ message: "Check the full redirect URL and try again.", variant: "error" })
          continue
        }
      }
      const status = await attempt.status()
      if (status === "complete") { complete = true; return "Account connected." }
      if (status !== "pending") throw new Error("Sign-in did not complete.")
      ctx.ui.toast.show({ message: "Still waiting for browser authorization." })
    }
  } finally {
    await attempt.cancel()
  }
}

export function accountActions(ctx: Plugin.Context, signal: AbortSignal) {
  const { dialog } = ctx.ui
  return async (action: string, account?: QuotaAccount): Promise<string | undefined> => {
    const client = ctx.client
    const rpc = client.rpc(quotaRpc)
    const opts = { signal }
    if (action === "Import account" || action === "Export account") {
      // TUI Context supplies the connected client but no transport URL. A CLI
      // launched with --server bypasses the default local/standalone service.
      const args = process.argv
      for (let i = 0; i < args.length; i++) {
        if (args[i] === "--server") checkTransferTransport(args[i + 1])
        else if (args[i].startsWith("--server=")) checkTransferTransport(args[i].slice(9))
      }
      if (process.env.OPENCODE_SERVER_URL) checkTransferTransport(process.env.OPENCODE_SERVER_URL)
    }
    if (action === "Add account" || action === "Reconnect") return signIn(ctx, signal, account)
    if (action === "Import account") {
      const path = await browseBackup(ctx, "import", signal)
      if (!path) return
      const result = await importBackup(client, await readBackup(path), signal)
      if (result === "relinkActive") return "OpenCode selected the imported older sign-in. Reconnect it or select another account."
      return result === "relink" ? "Imported. Reconnect this older sign-in." : "Account imported and selected."
    }
    if (!account) return
    const { id } = account
    if (action === "Switch to this account") {
      await rpc.switchAccount({ id }, opts)
      return `Switched to ${account.label}.`
    }
    if (action === "Export account") {
      const folder = await browseBackup(ctx, "export", signal)
      if (!folder) return
      let value = "openai-account.json"
      let description = folder
      while (!signal.aborted) {
        const name = (await dialog.prompt({ title: "Save account JSON", description, value }))?.trim()
        if (name === undefined || signal.aborted) return
        value = name
        if (!name || /[\\/:\x00-\x1f]/.test(name) || !/\.json$/i.test(name)) {
          description = `Enter a .json filename in ${folder}.`
          continue
        }
        const path = join(folder, name)
        if (await exportBackup(client, id, path, "new", signal) === "exists") {
          description = `${name} already exists. Choose another filename in ${folder}.`; continue
        }
        return "Account JSON saved."
      }
    }
    if (action === "Use a reset credit") {
      if (!await dialog.confirm({ title: "Use a reset credit?", message: `Spend one credit to reset limits for ${account.label}?`,
        label: { confirm: "Use 1 credit", cancel: "Cancel" } })) return
      const outcome = await redeemResetCredit(client, account, signal)
      const messages: Record<string, string> = { reset: "Codex limits reset.", nothingToReset: "Nothing to reset.",
        noCredit: "No reset credit available.", alreadyRedeemed: "Credit already redeemed." }
      return messages[outcome]
    }
    if (action === "Verify and replace old sign-in") {
      const accounts = () => rpc.accounts({}, opts) as Promise<QuotaAccount[]>
      const candidate = (await accounts()).find(a => a.id === account.replacementID)
      if (!candidate) throw new Error("Replacement unavailable.")
      if (!await dialog.confirm({ title: `Replace ${account.label}?`,
        message: `Keep ${candidate.description} and remove the old ${account.label} sign-in.`,
        label: { confirm: "Replace sign-in", cancel: "Cancel" } })) return
      await replaceSignIn(client, id, candidate, signal)
      return "Old sign-in replaced."
    }
  }
}
