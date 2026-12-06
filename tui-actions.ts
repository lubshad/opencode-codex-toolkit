import type { Plugin } from "@opencode/plugin/tui"
import { spawn } from "node:child_process"
import { open, unlink } from "node:fs/promises"
import { join } from "node:path"
import { browseBackup } from "./tui-file-picker"
import { checkTransferTransport, importBackup, readBackup } from "./account-transfer-client"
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
  const oauth = ctx.client.integration.oauth
  const { data } = await oauth.connect({ integrationID: "openai", methodID: "chatgpt-browser",
    ...(account ? { label: `${account.label} (browser)` } : {}) }, { signal })
  const attempt = { integrationID: "openai", attemptID: data.attemptID }
  let complete = false
  try {
    openBrowser(data.url)
    while (!signal.aborted) {
      let watching = true
      const watch = async () => {
        try {
          const state = (await oauth.status(attempt, { signal })).data.status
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
          description: `Sign in with your browser:\n${data.url}\n\nWaiting for authorization.${data.paste ? " For remote sign-in, paste the full redirect URL." : ""}`,
          placeholder: data.paste ? "Redirect URL (optional)" : "Enter to check sign-in",
        })
      } finally { watching = false; clearTimeout(timer) }
      if (complete) return "Account connected."
      if (code === undefined || signal.aborted) return
      if (data.paste && code.trim()) await oauth.complete({ ...attempt, code: code.trim() }, { signal })
      const status = (await oauth.status(attempt, { signal })).data.status
      if (status === "complete") { complete = true; return "Account connected." }
      if (status !== "pending") throw new Error("Sign-in did not complete.")
      ctx.ui.toast.show({ message: "Still waiting for browser authorization." })
    }
  } finally {
    if (!complete) await oauth.cancel(attempt).catch(() => {})
  }
}

export function accountActions(ctx: Plugin.Context, signal: AbortSignal) {
  const keys = new Map<string, string>()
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
      return result === "relink" ? "Imported. Reconnect this older sign-in." : "Account imported and selected."
    }
    if (!account) return
    const { id, identity } = account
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
        const file = await open(path, "wx", 0o600).catch(error => {
          if (error.code !== "EEXIST") throw error
          return undefined
        })
        if (!file) { description = `${name} already exists. Choose another filename in ${folder}.`; continue }
        try {
          const { bundle } = await rpc.exportAccount({ id }, opts) as { bundle: string }
          await file.writeFile(bundle, { signal })
        } catch (error) {
          await file.close()
          await unlink(path).catch(() => {})
          throw error
        }
        await file.close()
        return "Account JSON saved."
      }
    }
    if (action === "Use a reset credit") {
      if (!await dialog.confirm({ title: "Use a reset credit?", message: `Spend one credit to reset limits for ${account.label}?`,
        label: { confirm: "Use 1 credit", cancel: "Cancel" } })) return
      const key = keys.get(id) ?? crypto.randomUUID()
      keys.set(id, key)
      const { outcome } = await rpc.redeem({ id, identity, idempotencyKey: key }, opts) as { outcome: string }
      keys.delete(id)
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
      const latest = await accounts()
      const old = latest.find(a => a.id === id)
      if (old?.replacementID !== candidate.id || !latest.some(a => a.id === candidate.id && a.identity === candidate.identity))
        throw new Error("Replacement changed.")
      await client.credential.update({ credentialID: candidate.id, label: old.label }, opts)
      if (old.active) await client.credential.activate({ credentialID: candidate.id }, opts)
      await client.credential.remove({ credentialID: id }, opts)
      return "Old sign-in replaced."
    }
  }
}
