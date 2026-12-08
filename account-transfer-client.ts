import { importAccount } from "./account-workflows"
import { randomUUID } from "node:crypto"
import { open, rename, rm } from "node:fs/promises"
import type { OpenCodeClient } from "@opencode/client"
import { transferLimit } from "./account-transfer"
import { quotaRpc, type QuotaAccount } from "./quota-rpc"
import { exportErrors, type ExportError } from "./export-errors"

export async function exportBackup(server: OpenCodeClient, id: string, path: string,
  policy: "new" | "replace", signal: AbortSignal) {
  signal.throwIfAborted()
  const output = policy === "new" ? path : `${path}.${randomUUID()}.tmp`
  const saveError = () => new Error("Could not save the backup. Choose a new file in a writable folder.")
  const file = await open(output, "wx", 0o600).catch(error => {
    if (policy === "new" && error.code === "EEXIST") return undefined
    throw saveError()
  })
  if (!file) return "exists"
  try {
    try {
      const { bundle } = await server.rpc(quotaRpc).exportAccount({ id }, { signal })
        .catch((error: { type?: unknown; data?: { reason?: unknown } } | null) => {
          const reason = error?.data?.reason
          if (error?.type === "export_failed" && typeof reason === "string" && Object.hasOwn(exportErrors, reason))
            throw new Error(exportErrors[reason as ExportError])
          throw new Error("Could not export this ChatGPT account.")
        }) as { bundle: string }
      await file.writeFile(bundle, { signal }).catch(() => { throw saveError() })
    } finally { await file.close() }
    signal.throwIfAborted()
    if (policy === "replace") await rename(output, path).catch(() => { throw saveError() })
    return "exported"
  } catch (error) {
    await rm(output, { force: true }).catch(() => {})
    throw error
  }
}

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

export function importBackup(server: OpenCodeClient, bundle: string, signal: AbortSignal) {
  return importAccount(server.credential, () => server.rpc(quotaRpc).accounts({}, { signal }) as Promise<QuotaAccount[]>, bundle, signal)
}
