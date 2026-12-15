import type { Plugin } from "@opencode/plugin/tui"
import { spawn } from "node:child_process"
import { reconnectTarget, redeemResetCredit, replaceSignIn } from "./account-operations"
import { basename, join } from "node:path"
import { browseBackup } from "./tui-file-picker"
import { beginBrowserSignIn } from "./browser-sign-in"
import { checkTransferTransport, exportBackup, importBackups } from "./account-transfer-client"
import type { ImportOutcome } from "./account-workflows"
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
  const attempt = await beginBrowserSignIn(ctx.client.integration.oauth, reconnectTarget(ctx.client, account, signal), signal)
  const success = () => account ? attempt.message() : "Account connected."
  let complete = false
  try {
    signal.throwIfAborted()
    openBrowser(attempt.url)
    while (!signal.aborted) {
      let expired = false
      const stop = attempt.watch(state => {
        if (state === "pending") return
        complete = state === "complete"
        expired = !complete
        ctx.ui.dialog.clear()
      })
      let code: string | undefined
      try {
        code = await ctx.ui.dialog.prompt({
          title: account ? `Reconnect ${account.label}` : "Add Codex account",
          description: `Sign in with your browser:\n${attempt.url}\n\nWaiting for authorization.${attempt.paste ? " For remote sign-in, paste the full redirect URL." : ""}`,
          placeholder: attempt.paste ? "Redirect URL (optional)" : "Enter to check sign-in",
        })
      } finally { stop() }
      if (complete) return success()
      if (expired) throw new Error("Sign-in did not complete.")
      if (code === undefined || signal.aborted) return
      const { status, redirectRejected } = attempt.paste && code.trim() ? await attempt.submit(code)
        : { status: await attempt.status(), redirectRejected: false }
      if (signal.aborted) return
      if (status === "complete") { complete = true; return success() }
      if (status !== "pending") throw new Error("Sign-in did not complete.")
      ctx.ui.toast.show(redirectRejected ? { message: "Check the full redirect URL and try again.", variant: "error" }
        : { message: "Still waiting for browser authorization." })
    }
  } finally {
    await attempt.cancel()
  }
}

export function accountActions(ctx: Plugin.Context, signal: AbortSignal) {
  const { dialog } = ctx.ui
  return async (action: string, account?: QuotaAccount, accounts: readonly QuotaAccount[] = []): Promise<string | ImportOutcome | undefined> => {
    const client = ctx.client
    const rpc = client.rpc(quotaRpc)
    const opts = { signal }
    if (action === "Import accounts" || action === "Export account" || action === "Export all") {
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
    if (action === "Import accounts") {
      const path = await browseBackup(ctx, "import", signal)
      if (!path) return
      const confirmed = await dialog.confirm({
        title: `Import ${basename(path)}?`,
        message: "Import the saved accounts from this backup into the connected OpenCode server.",
        label: { confirm: "Import", cancel: "Cancel" },
      })
      if (!confirmed || signal.aborted) return
      return importBackups(client, [path], signal)
    }
    if (action === "Export account" || action === "Export all") {
      const selection = action === "Export all" ? await selectExport(ctx, accounts, signal) : account?.id
      if (selection === undefined || signal.aborted) return
      const folder = await browseBackup(ctx, "export", signal)
      if (!folder) return
      let value = Array.isArray(selection) ? "openai-accounts.json" : "openai-account.json"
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
        if (await exportBackup(client, selection, path, "new", signal) === "exists") {
          description = `${name} already exists. Choose another filename in ${folder}.`; continue
        }
        return "Account JSON saved."
      }
    }
    if (!account) return
    const { id } = account
    if (action === "Switch to this account") {
      await rpc.switchAccount({ id }, opts)
      return `Switched to ${account.label}.`
    }
    if (action === "Rename") {
      const name = await dialog.prompt({ title: "Rename account", value: account.label })
      if (name === undefined || signal.aborted) return
      const label = name.trim()
      if (!label) throw new Error("Enter a name for the account.")
      if (label === account.label) return
      await client.credential.update({ credentialID: id, label }, opts)
      return "Account renamed."
    }
    if (action === "Remove") {
      const confirmed = await dialog.confirm({
        title: `Remove ${account.label}?`,
        message: "This removes the saved sign-in from this OpenCode server.",
        label: { confirm: "Remove account", cancel: "Cancel" },
      })
      if (!confirmed || signal.aborted) return
      await client.credential.remove({ credentialID: id }, opts)
      return "Account removed."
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

async function selectExport(ctx: Plugin.Context, accounts: readonly QuotaAccount[], signal: AbortSignal) {
  const candidates = accounts.filter(account => account.exportable)
  if (!candidates.length) return
  const checked = new Set(candidates.map(account => account.id))
  const exportSelected = "export-selected"
  let current: string | undefined
  while (!signal.aborted) {
    const choice = await ctx.ui.dialog.select({
      title: "Export accounts",
      placeholder: "Filter accounts…",
      current,
      options: [
        { title: `Export selected accounts (${checked.size})`, value: exportSelected, disabled: !checked.size },
        ...candidates.map(account => ({
          title: `${checked.has(account.id) ? "[x]" : "[ ]"} ${account.label}`,
          value: `account:${account.id}`, description: account.summary ?? account.description,
        })),
      ],
    })
    if (choice === undefined || signal.aborted) return
    if (choice === exportSelected) return checked.size ? candidates.filter(account => checked.has(account.id)).map(account => account.id) : undefined
    const id = choice.slice("account:".length)
    if (checked.has(id)) checked.delete(id)
    else checked.add(id)
    current = choice
  }
}
