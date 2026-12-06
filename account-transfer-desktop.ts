import { BrowserWindow, dialog } from "electron"
import { randomUUID } from "node:crypto"
import { rename, rm, writeFile } from "node:fs/promises"
import { Schema } from "effect"
import { Ipc } from "@opencode/plugin/gui"
import type { MainContext } from "@opencode/plugin/gui/main"
import { OpenCode } from "@opencode/client"
import { checkTransferTransport, importBackup, readBackup } from "./account-transfer-client"
import { exportErrors, type ExportError } from "./export-errors"
import { quotaRpc } from "./quota-rpc"

const result = Schema.Literals(["cancelled", "exported", "imported", "relink"])
const base = { serverID: Schema.String }
export const accountTransferIpc = Ipc.define({
  id: "opencode-codex-toolkit.account-transfer",
  methods: {
    export: { input: Schema.Struct({ ...base, id: Schema.String }), output: result },
    import: { input: Schema.Struct(base), output: result },
  },
})

const filters = [{ name: "OpenCode account JSON", extensions: ["json"] }]

export function setupAccountTransferDesktop(ctx: MainContext) {
  function client(id: string) {
    const server = ctx.serverEndpoints.get(id)
    if (!server) throw new Error("OpenCode server unavailable.")
    checkTransferTransport(server.url)
    return OpenCode.make({
      baseUrl: server.url, headers: server.headers,
      fetch: (input, init) => fetch(input, { ...init, redirect: "error" }),
    })
  }

  ctx.provide(accountTransferIpc, {
    export: async ({ serverID, id }, caller) => {
      const window = BrowserWindow.fromId(caller.window)
      if (!window) return "cancelled"
      const server = client(serverID)
      const file = await dialog.showSaveDialog(window, {
        title: "Export account", defaultPath: "openai-account.json", filters,
        properties: ["showOverwriteConfirmation"],
      })
      if (file.canceled || !file.filePath) return "cancelled"
      caller.signal.throwIfAborted()
      const { bundle } = await server.rpc(quotaRpc).exportAccount({ id }, { signal: caller.signal })
        .catch((error: { type?: unknown; data?: { reason?: unknown } } | null) => {
          const reason = error?.data?.reason
          if (error?.type === "export_failed" && typeof reason === "string" && Object.hasOwn(exportErrors, reason)) {
            throw new Error(exportErrors[reason as ExportError])
          }
          throw new Error("Could not export this ChatGPT account.")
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
    import: async ({ serverID }, caller) => {
      const window = BrowserWindow.fromId(caller.window)
      if (!window) return "cancelled"
      const file = await dialog.showOpenDialog(window, { title: "Import account", properties: ["openFile"], filters })
      if (file.canceled || !file.filePaths[0]) return "cancelled"
      const bundle = await readBackup(file.filePaths[0])
      const server = client(serverID)
      return importBackup(server, bundle, caller.signal)
    },
  })
}
