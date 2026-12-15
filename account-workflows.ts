import type { OpenCodeClient } from "@opencode/client"
import type { QuotaAccount } from "./quota-rpc"
import { parseTransfers } from "./account-transfer"
import { exportErrors, inactiveImportRequired } from "./export-errors"

type CredentialClient = OpenCodeClient["credential"]
type TransferEntry = ReturnType<typeof parseTransfers>[number]

export const importErrors = {
  invalid: "Choose an OpenCode JSON export containing one or more ChatGPT accounts.",
  duplicate: "The selected backups contain duplicate accounts.",
  existing: "The source account is already on this server.",
  destination: "Could not check accounts on the destination server.",
  save: "OpenCode could not save the imported sign-in.",
  name: "Sign-in imported, but its name could not be updated. Check the saved account before continuing.",
  select: "Sign-in imported, but could not be selected for chat. Select it from Codex Usage and try again.",
  inactive: inactiveImportRequired,
  transport: exportErrors.transport,
} as const
export type ImportFailureReason = keyof typeof importErrors
export type ImportOutcome = { saved: number; reconnect: number; reconnectActive: boolean } |
  { reason: ImportFailureReason; saved: number; total: number }

export function accountImportMessage(outcome: ImportOutcome) {
  if ("reason" in outcome) {
    const prefix = outcome.saved && outcome.total > 1 ? `Saved ${outcome.saved} of ${outcome.total} accounts. ` : ""
    return prefix + importErrors[outcome.reason]
  }
  const { saved, reconnect, reconnectActive } = outcome
  if (saved === 1) {
    if (reconnectActive) return "Older sign-in imported and active. Reconnect it before using chat."
    return reconnect ? "Account imported. Reconnect it from Codex Usage." : "Account imported and selected."
  }
  const message = `${saved} accounts imported.`
  if (reconnectActive) return message + " OpenCode selected an older sign-in. Reconnect it before using chat."
  return reconnect ? message + " Reconnect older sign-ins from Codex Usage." : message
}

export async function importAccounts(client: CredentialClient, accounts: () => Promise<QuotaAccount[]>, bundles: string[], signal?: AbortSignal): Promise<ImportOutcome> {
  let saved = 0
  let total = 0
  const failed = (reason: ImportFailureReason) => ({ reason, saved, total })
  let entries: TransferEntry[]
  try {
    entries = bundles.flatMap(parseTransfers)
  } catch {
    return failed("invalid")
  }
  total = entries.length
  if (!total) return failed("invalid")
  if (new Set(entries.map(account => account.id)).size !== entries.length)
    return failed("duplicate")

  signal?.throwIfAborted()
  const existing = await accounts().catch(() => undefined)
  if (!existing) return failed("destination")
  const ids = new Set(existing.map(row => row.id))
  if (entries.some(account => ids.has(account.id))) return failed("existing")
  if (!existing.some(row => row.active)) {
    // OpenCode selects the first credential when the destination has no selection.
    const browser = entries.filter(account => account.value.methodID === "chatgpt-browser")
    const first = browser.find(account => account.active) ?? browser[0]
    if (!first) return failed("inactive")
    if (entries[0] !== first) entries = [first, ...entries.filter(account => account !== first)]
  }

  const options = { signal }
  let reconnect = 0
  let reconnectActive = false
  for (const { id, label, value } of entries) {
    signal?.throwIfAborted()
    const credential = await client.create({ id, integrationID: "openai", label, value, activate: false }, options)
      .catch(() => undefined)
    if (!credential) return failed("save")
    saved++
    const renamed = await client.update({ credentialID: credential.id, label }, options).then(() => true, () => false)
    if (!renamed) return failed("name")
    if (value.methodID !== "chatgpt-browser") {
      reconnect++
      reconnectActive ||= !!credential.active
    } else if (total === 1) {
      const selected = await client.activate({ credentialID: credential.id }, options).then(() => true, () => false)
      if (!selected) return failed("select")
    }
  }
  return { saved, reconnect, reconnectActive }
}

export async function replaceAccount(credentialClient: OpenCodeClient["credential"], accounts: () => Promise<QuotaAccount[]>, oldID: string,
  confirmed: Pick<QuotaAccount, "id" | "identity">, signal?: AbortSignal) {
  const latest = await accounts()
  const old = latest.find(row => row.id === oldID)
  if (!old || old.id === confirmed.id || old.identity !== confirmed.identity || old.replacementID !== confirmed.id ||
    !latest.some(row => row.id === confirmed.id && row.identity === confirmed.identity)) {
    throw new Error("Replacement changed.")
  }
  await handoff(credentialClient, old, confirmed.id, signal)
}

export async function handoff(credentialClient: CredentialClient, old: Pick<QuotaAccount, "id" | "label" | "active">, newID: string, signal?: AbortSignal) {
  const options = { signal }
  await credentialClient.update({ credentialID: newID, label: old.label }, options)
  if (old.active) await credentialClient.activate({ credentialID: newID }, options)
  await credentialClient.remove({ credentialID: old.id }, options)
}
