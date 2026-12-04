import { BrowserWindow, dialog } from "electron"
import { randomUUID } from "node:crypto"
import { open, rename, rm, writeFile } from "node:fs/promises"
import { Schema } from "effect"
import { Ipc } from "@opencode/plugin/gui"
import type { MainContext } from "@opencode/plugin/gui/main"
import { OpenCode } from "@opencode/client"
import { decryptTransfer, transferLimit } from "./account-transfer"
import { exportErrors, type ExportError } from "./export-errors"
import { quotaRpc, type QuotaAccount } from "./quota-rpc"

const result = Schema.Literals(["cancelled", "exported", "imported", "relink"])
const base = { serverID: Schema.String, passphrase: Schema.String }
export const accountTransferIpc = Ipc.define({
  id: "opencode-codex-toolkit.account-transfer",
  methods: {
    export: { input: Schema.Struct({ ...base, id: Schema.String }), output: result },
    chooseBackup: { input: Schema.Struct({}), output: Schema.NullOr(Schema.String) },
    import: { input: Schema.Struct({ ...base, bundle: Schema.String }), output: result },
  },
})

const filters = [{ name: "Encrypted Codex account backup", extensions: ["codex-account"] }]

async function readBackup(path: string) {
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

export function setupAccountTransferDesktop(ctx: MainContext) {
  function client(id: string) {
    const server = ctx.serverEndpoints.get(id)
    if (!server) throw new Error("OpenCode server unavailable.")
    const url = new URL(server.url)
    if (url.protocol !== "https:" && !(url.protocol === "http:" && ["localhost", "127.0.0.1", "[::1]"].includes(url.hostname))) {
      throw new Error("Account transfer requires HTTPS or a local connection.")
    }
    return OpenCode.make({
      baseUrl: server.url, headers: server.headers,
      fetch: (input, init) => fetch(input, { ...init, redirect: "error" }),
    })
  }

  ctx.provide(accountTransferIpc, {
    export: async ({ serverID, id, passphrase }, caller) => {
      const window = BrowserWindow.fromId(caller.window)
      if (!window) return "cancelled"
      const server = client(serverID)
      const file = await dialog.showSaveDialog(window, {
        title: "Export account with Codex profile", defaultPath: "codex-backup.codex-account", filters,
        properties: ["showOverwriteConfirmation"],
      })
      if (file.canceled || !file.filePath) return "cancelled"
      caller.signal.throwIfAborted()
      const { bundle } = await server.rpc(quotaRpc).exportAccount({ id, passphrase }, { signal: caller.signal })
        .catch((error: { type?: unknown; data?: { reason?: unknown } } | null) => {
          const reason = error?.data?.reason
          if (error?.type === "export_failed" && typeof reason === "string" && Object.hasOwn(exportErrors, reason)) {
            throw new Error(exportErrors[reason as ExportError])
          }
          throw new Error("Could not export this linked ChatGPT account.")
        }) as { bundle: string }
      const temporary = `${file.filePath}.${randomUUID()}.tmp`
      try {
        await writeFile(temporary, bundle, { flag: "wx", mode: 0o600 })
        caller.signal.throwIfAborted()
        await rename(temporary, file.filePath)
      } catch {
        throw new Error("Could not save the backup. Choose a new file in a writable folder.")
      } finally {
        await rm(temporary, { force: true }).catch(() => {})
      }
      return "exported"
    },
    chooseBackup: async (_input, caller) => {
      const window = BrowserWindow.fromId(caller.window)
      if (!window) return null
      const file = await dialog.showOpenDialog(window, { title: "Import account with Codex profile", properties: ["openFile"], filters })
      if (file.canceled || !file.filePaths[0]) return null
      return readBackup(file.filePaths[0])
    },
    import: async ({ serverID, passphrase, bundle }, caller) => {
      const server = client(serverID)
      let account: Awaited<ReturnType<typeof decryptTransfer>>
      try {
        account = await decryptTransfer(bundle, passphrase)
      } catch {
        throw new Error("Could not open the backup. Check the file and passphrase.")
      }
      const options = { signal: caller.signal }
      const quota = server.rpc(quotaRpc)
      const existing = await quota.accounts({}, options)
        .catch(() => { throw new Error("Could not check accounts on the destination server.") }) as QuotaAccount[]
      if (existing.some(row => row.id === account.sourceID)) throw new Error("The source account is already on this server.")
      const credential = await server.credential.create({
        integrationID: "openai", label: account.label, value: account.credential, activate: false,
      }, options).catch(() => { throw new Error("OpenCode could not save the imported sign-in.") })
      // Create may return an existing credential. Apply the exported name explicitly.
      await server.credential.update({ credentialID: credential.id, label: account.label }, options)
        .catch(() => { throw new Error("Sign-in imported, but its name could not be updated. Retry the import.") })
      let restored = false
      try {
        const profile = await quota.restoreProfile({ id: credential.id, bundle, passphrase }, options) as { restored: boolean }
        restored = profile.restored
      } catch {
        // Chat credentials and the Codex profile have independent sign-ins.
      }
      await server.credential.activate({ credentialID: credential.id }, options)
        .catch(() => { throw new Error("Sign-in imported, but could not be selected for chat. Select it from Codex Usage and try again.") })
      return restored ? "imported" : "relink"
    },
  })
}
