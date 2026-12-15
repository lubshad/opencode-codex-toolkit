import { importAccounts } from "./account-workflows"
import type { OpenCodeClient } from "@opencode/client"
import { readBackup, saveBackup } from "./private-backup"
import { quotaRpc, type QuotaAccount, type MatchPlan } from "./quota-rpc"
import { AccountExportError, accountExportError } from "./export-errors"

export { readBackup } from "./private-backup"

export async function exportBackup(server: OpenCodeClient, selection: string | string[], path: string,
  policy: "new" | "replace", signal: AbortSignal) {
  const result = await saveBackup(path, policy, async () => {
    const rpc = server.rpc(quotaRpc)
    const request = typeof selection === "string"
      ? rpc.exportAccount({ id: selection }, { signal })
      : rpc.exportAccounts({ ids: selection }, { signal })
    const { bundle } = await request
      .catch(error => { throw accountExportError(error) }) as { bundle: string }
    return bundle
  }, signal)
  return result === "saved" ? "exported" : result
}

export function checkTransferTransport(endpoint: string) {
  const url = new URL(endpoint)
  if (url.protocol !== "https:" && !(url.protocol === "http:" && ["localhost", "127.0.0.1", "[::1]"].includes(url.hostname))) {
    throw new AccountExportError("transport")
  }
}

export async function importBackups(server: OpenCodeClient, paths: string[], signal: AbortSignal) {
  const bundles = []
  for (const path of paths) {
    signal.throwIfAborted()
    bundles.push(await readBackup(path))
  }
  signal.throwIfAborted()
  return importAccounts(server.credential, () => server.rpc(quotaRpc).accounts({}, { signal }) as Promise<QuotaAccount[]>,
    request => server.rpc(quotaRpc).matchSignIn(request, { signal }) as Promise<MatchPlan>, bundles, signal)
}
