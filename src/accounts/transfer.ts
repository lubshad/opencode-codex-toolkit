import { chatGPTMethod } from "../auth/chatgpt-method.ts"

export const transferLimit = 192 * 1024
const object = (value: unknown): value is Record<string, unknown> => !!value && typeof value === "object" && !Array.isArray(value)
const text = (value: unknown): value is string => typeof value === "string" && value.length > 0

// `opencode auth export` writes an array of credential entries, even for a single sign-in.
function validTransferEntry(entry: unknown) {
  if (!object(entry) || entry.integrationID !== "openai" || !text(entry.id) || !text(entry.label) ||
    typeof entry.active !== "boolean") return
  const value = entry.value
  if (!object(value) || value.type !== "oauth" || !chatGPTMethod(value.methodID) || !text(value.access) ||
    !text(value.refresh) || typeof value.expires !== "number" || !Number.isSafeInteger(value.expires) ||
    (value.metadata !== undefined && !object(value.metadata))) return
  return { id: entry.id, integrationID: "openai", label: entry.label, active: entry.active,
    value: { type: "oauth" as const, methodID: value.methodID, access: value.access, refresh: value.refresh,
      expires: value.expires, ...(object(value.metadata) ? { metadata: value.metadata } : {}) } }
}

export function accountBackupEntry({ id, label, active }: { id: string; label: string; active: boolean }, value: unknown) {
  return validTransferEntry({ id, label, active, integrationID: "openai", value })
}

export function parseTransfers(bundle: string) {
  const entries: unknown = JSON.parse(bundle)
  if (!Array.isArray(entries) || !entries.length) throw new Error("Expected at least one account.")
  return entries.map(entry => {
    const account = validTransferEntry(entry)
    if (!account) throw new Error("Invalid OpenCode sign-in.")
    return account
  })
}
