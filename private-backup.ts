import { randomUUID } from "node:crypto"
import { lstat, open, rename, rm } from "node:fs/promises"
import { dirname, join } from "node:path"
import { transferLimit } from "./account-transfer"
import { AccountExportError } from "./export-errors"

const invalid = () => new Error("Invalid account backup.")
const saveError = () => new AccountExportError("destination")

export async function readBackup(path: string) {
  const file = await open(path, "r")
  try {
    const stats = await file.stat()
    if (!stats.isFile() || stats.size > transferLimit) throw invalid()
    const buffer = Buffer.alloc(transferLimit + 1)
    const { bytesRead } = await file.read(buffer, 0, buffer.length, 0)
    if (bytesRead !== stats.size) throw invalid()
    return buffer.toString("utf8", 0, bytesRead)
  } finally { await file.close() }
}

export async function saveBackup(path: string, policy: "new" | "replace", load: () => Promise<string | Buffer>,
  signal?: AbortSignal) {
  signal?.throwIfAborted()
  if (policy === "replace") {
    const destination = await lstat(path).catch(error => {
      if (error.code !== "ENOENT") throw saveError()
    })
    if (destination?.isDirectory()) throw saveError()
  }
  const output = policy === "new" ? path : join(dirname(path), `.${randomUUID()}.tmp`)
  const file = await open(output, "wx", 0o600).catch(error => {
    if (policy === "new" && error.code === "EEXIST") return undefined
    throw saveError()
  })
  if (!file) return "exists"
  try {
    try {
      const bundle = await load()
      const bytes = Buffer.byteLength(bundle)
      if (!bytes || bytes > transferLimit) throw invalid()
      await file.writeFile(bundle, { signal }).catch(() => { throw saveError() })
    } finally { await file.close() }
    signal?.throwIfAborted()
    if (policy === "replace") await rename(output, path).catch(() => { throw saveError() })
    return "saved"
  } catch (error) {
    await rm(output, { force: true }).catch(() => {})
    throw error
  }
}
