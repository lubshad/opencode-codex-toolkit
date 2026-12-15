import { BrowserWindow, dialog } from "electron"
import { Schema } from "effect"
import { Ipc } from "@opencode/plugin/gui"
import type { MainContext } from "@opencode/plugin/gui/main"
import { OpenCode } from "@opencode/client"
import { checkTransferTransport, exportBackup, importBackups } from "./account-transfer-client"
import { AccountExportError, exportErrors, type ExportError } from "./export-errors"
import { importErrors, type ImportFailureReason } from "./account-workflows"

const base = { serverID: Schema.String }
export const accountTransferIpc = Ipc.define({
  id: "opencode-codex-toolkit.account-transfer",
  methods: {
    export: {
      input: Schema.Union([Schema.Struct({ ...base, id: Schema.String }), Schema.Struct({ ...base, ids: Schema.Array(Schema.String) })]),
      output: Schema.Union([Schema.Literals(["cancelled", "exported"]),
        Schema.Struct({ reason: Schema.Literals(Object.keys(exportErrors) as ExportError[]) })]),
    },
    import: {
      input: Schema.Struct(base),
      output: Schema.Union([Schema.Literal("cancelled"), Schema.Struct({
        saved: Schema.Number, reconnect: Schema.Number, reconnectActive: Schema.Boolean,
        updated: Schema.optionalKey(Schema.Number), skipped: Schema.optionalKey(Schema.Number),
      }), Schema.Struct({
        reason: Schema.Literals(Object.keys(importErrors) as ImportFailureReason[]), saved: Schema.Number, total: Schema.Number,
      })]),
    },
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
    export: async (input, caller) => {
      const window = BrowserWindow.fromId(caller.window)
      if (!window) return "cancelled"
      const batch = "ids" in input
      const selection = batch ? [...input.ids] : input.id
      if (!selection.length) return "cancelled"
      try {
        const server = client(input.serverID)
        const file = await dialog.showSaveDialog(window, {
          title: batch ? "Export accounts" : "Export account",
          defaultPath: batch ? "openai-accounts.json" : "openai-account.json", filters,
          properties: ["showOverwriteConfirmation"],
        })
        if (file.canceled || !file.filePath) return "cancelled"
        await exportBackup(server, selection, file.filePath, "replace", caller.signal)
      } catch (error) {
        if (error instanceof AccountExportError) return { reason: error.reason }
        throw error
      }
      return "exported"
    },
    import: async ({ serverID }, caller) => {
      const window = BrowserWindow.fromId(caller.window)
      if (!window) return "cancelled"
      try {
        const server = client(serverID)
        const file = await dialog.showOpenDialog(window, { title: "Import accounts", properties: ["openFile", "multiSelections"], filters })
        if (file.canceled || !file.filePaths.length) return "cancelled"
        return await importBackups(server, file.filePaths, caller.signal)
      } catch (error) {
        if (error instanceof AccountExportError && error.reason === "transport") return { reason: "transport", saved: 0, total: 0 }
        throw error
      }
    },
  })
}
