import { open } from "node:fs/promises"
import type { OpenCodeClient } from "@opencode/client"
import { parseTransfer, transferLimit } from "./account-transfer"
import { quotaRpc, type QuotaAccount } from "./quota-rpc"

export function checkTransferTransport(endpoint: string) {
  const url = new URL(endpoint)
  if (url.protocol !== "https:" && !(url.protocol === "http:" && ["localhost", "127.0.0.1", "[::1]"].includes(url.hostname))) {
    throw new Error("Account transfer requires HTTPS or a local connection.")
  }
}

export async function readBackup(path: string) {
  const file = await open(path, "r")
  try {
    const stats = await file.stat()
    if (!stats.isFile() || stats.size > transferLimit) throw new Error("Invalid account backup.")
    const buffer = Buffer.alloc(transferLimit + 1)
    const { bytesRead } = await file.read({ buffer, offset: 0, length: buffer.length, position: 0 })
    if (bytesRead !== stats.size) throw new Error("Invalid account backup.")
    return buffer.toString("utf8", 0, bytesRead)
  } finally {
    await file.close()
  }
}

export async function importBackup(server: OpenCodeClient, bundle: string, signal: AbortSignal) {
  let account: ReturnType<typeof parseTransfer>
  try { account = parseTransfer(bundle) } catch {
    throw new Error("Choose an OpenCode JSON export containing one ChatGPT account.")
  }
  const options = { signal }
  const existing = await server.rpc(quotaRpc).accounts({}, options)
    .catch(() => { throw new Error("Could not check accounts on the destination server.") }) as QuotaAccount[]
  if (existing.some(row => row.id === account.id)) throw new Error("The source account is already on this server.")
  const credential = await server.credential.create({
    integrationID: "openai", label: account.label, value: account.value, activate: false,
  }, options).catch(() => { throw new Error("OpenCode could not save the imported sign-in.") })
  await server.credential.update({ credentialID: credential.id, label: account.label }, options)
    .catch(() => { throw new Error("Sign-in imported, but its name could not be updated. Retry the import.") })
  if (account.value.methodID !== "chatgpt-browser") return "relink"
  await server.credential.activate({ credentialID: credential.id }, options)
    .catch(() => { throw new Error("Sign-in imported, but could not be selected for chat. Select it from Codex Usage and try again.") })
  return "imported"
}
