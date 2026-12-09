import { importAccount } from "./account-workflows"
import type { OpenCodeClient } from "@opencode/client"
import { saveBackup } from "./private-backup"
import { quotaRpc, type QuotaAccount } from "./quota-rpc"
import { exportErrors, type ExportError } from "./export-errors"

export { readBackup } from "./private-backup"

export async function exportBackup(server: OpenCodeClient, id: string, path: string,
  policy: "new" | "replace", signal: AbortSignal) {
  const result = await saveBackup(path, policy, async () => {
    const { bundle } = await server.rpc(quotaRpc).exportAccount({ id }, { signal })
      .catch((error: { type?: unknown; data?: { reason?: unknown } } | null) => {
        const reason = error?.data?.reason
        if (error?.type === "export_failed" && typeof reason === "string" && Object.hasOwn(exportErrors, reason))
          throw new Error(exportErrors[reason as ExportError])
        throw new Error("Could not export this ChatGPT account.")
      }) as { bundle: string }
    return bundle
  }, signal)
  return result === "saved" ? "exported" : result
}

export function checkTransferTransport(endpoint: string) {
  const url = new URL(endpoint)
  if (url.protocol !== "https:" && !(url.protocol === "http:" && ["localhost", "127.0.0.1", "[::1]"].includes(url.hostname))) {
    throw new Error("Account transfer requires HTTPS or a local connection.")
  }
}

export function importBackup(server: OpenCodeClient, bundle: string, signal: AbortSignal) {
  return importAccount(server.credential, () => server.rpc(quotaRpc).accounts({}, { signal }) as Promise<QuotaAccount[]>, bundle, signal)
}
