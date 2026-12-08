import type { OpenCodeClient } from "@opencode/client"
import type { QuotaAccount } from "./quota-rpc"
import { parseTransfer } from "./account-transfer"
import { inactiveImportRequired } from "./export-errors"

export async function importAccount(credentialClient: OpenCodeClient["credential"], accounts: () => Promise<QuotaAccount[]>, bundle: string, signal?: AbortSignal) {
  let account: ReturnType<typeof parseTransfer>
  try { account = parseTransfer(bundle) } catch {
    throw new Error("Choose an OpenCode JSON export containing one ChatGPT account.")
  }
  const options = { signal }
  const existing = await accounts()
    .catch(() => { throw new Error("Could not check accounts on the destination server.") })
  if (existing.some(row => row.id === account.id)) throw new Error("The source account is already on this server.")
  const older = account.value.methodID !== "chatgpt-browser"
  if (older && !existing.some(row => row.active)) throw new Error(inactiveImportRequired)
  const credential = await credentialClient.create({
    id: account.id, integrationID: "openai", label: account.label, value: account.value, activate: false,
  }, options).catch(() => { throw new Error("OpenCode could not save the imported sign-in.") })
  await credentialClient.update({ credentialID: credential.id, label: account.label }, options)
    .catch(() => { throw new Error("Sign-in imported, but its name could not be updated. Check the saved account before continuing.") })
  if (older) return credential.active ? "relinkActive" : "relink"
  await credentialClient.activate({ credentialID: credential.id }, options)
    .catch(() => { throw new Error("Sign-in imported, but could not be selected for chat. Select it from Codex Usage and try again.") })
  return "imported"
}

export async function replaceAccount(credentialClient: OpenCodeClient["credential"], accounts: () => Promise<QuotaAccount[]>, oldID: string,
  confirmed: Pick<QuotaAccount, "id" | "identity">, signal?: AbortSignal) {
  const options = { signal }
  const latest = await accounts()
  const old = latest.find(row => row.id === oldID)
  if (!old || old.id === confirmed.id || old.identity !== confirmed.identity || old.replacementID !== confirmed.id ||
    !latest.some(row => row.id === confirmed.id && row.identity === confirmed.identity)) {
    throw new Error("Replacement changed.")
  }
  await credentialClient.update({ credentialID: confirmed.id, label: old.label }, options)
  if (old.active) await credentialClient.activate({ credentialID: confirmed.id }, options)
  await credentialClient.remove({ credentialID: old.id }, options)
}
