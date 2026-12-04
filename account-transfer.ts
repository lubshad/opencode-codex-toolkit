import { chatGPTMethod } from "./chatgpt-method.ts"

export const transferLimit = 192 * 1024
const object = (value: unknown): value is Record<string, unknown> => !!value && typeof value === "object" && !Array.isArray(value)
const text = (value: unknown): value is string => typeof value === "string" && value.length > 0

// `opencode auth export` writes an array of credential entries, even for a single sign-in.
export function transferEntry(entry: unknown) {
  if (!object(entry) || entry.integrationID !== "openai" || !text(entry.id) || !text(entry.label) ||
    typeof entry.active !== "boolean") throw new Error("Invalid OpenCode credential entry.")
  const value = entry.value
  if (!object(value) || value.type !== "oauth" || !chatGPTMethod(value.methodID) || !text(value.access) ||
    !text(value.refresh) || typeof value.expires !== "number" || !Number.isSafeInteger(value.expires) ||
    (value.metadata !== undefined && !object(value.metadata))) throw new Error("Unsupported OpenCode sign-in.")
  return { id: entry.id, integrationID: "openai", label: entry.label, active: entry.active,
    value: { type: "oauth" as const, methodID: value.methodID, access: value.access, refresh: value.refresh,
      expires: value.expires, ...(object(value.metadata) ? { metadata: value.metadata } : {}) } }
}

export function parseTransfer(bundle: string) {
  const entries: unknown = JSON.parse(bundle)
  if (!Array.isArray(entries) || entries.length !== 1) throw new Error("Expected one account.")
  return transferEntry(entries[0])
}
