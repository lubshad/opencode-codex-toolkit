import { BrowserWindow, dialog } from "electron"
import { Schema } from "effect"
import { Ipc } from "@opencode/plugin/gui"
import type { MainContext } from "@opencode/plugin/gui/main"
import { OpenCode } from "@opencode/client"
import { checkTransferTransport, exportBackup, importBackup, readBackup } from "./account-transfer-client"

const result = Schema.Literals(["cancelled", "exported", "imported", "relink", "relinkActive"])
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
      await exportBackup(server, id, file.filePath, "replace", caller.signal)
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
