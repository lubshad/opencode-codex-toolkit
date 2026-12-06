import type { Plugin } from "@opencode/plugin/tui"
import { readdir } from "node:fs/promises"
import { homedir } from "node:os"
import { dirname, join } from "node:path"

// Import returns a file; export returns the directory selected with Save here.
export async function browseBackup(ctx: Plugin.Context, mode: "import" | "export", signal: AbortSignal, start = homedir()) {
  let directory = start
  while (!signal.aborted) {
    const parent = dirname(directory)
    const options: { title: string; value: string }[] = []
    if (parent !== directory) options.push({ title: "../", value: parent })
    try {
      const entries = await readdir(directory, { withFileTypes: true })
      if (mode === "export") options.unshift({ title: "Save here", value: directory })
      for (const entry of entries.sort((a, b) => Number(b.isDirectory()) - Number(a.isDirectory()) || a.name.localeCompare(b.name))) {
        if (entry.isDirectory() || (mode === "import" && entry.isFile() && /\.json$/i.test(entry.name))) {
          options.push({ title: entry.name + (entry.isDirectory() ? "/" : ""), value: join(directory, entry.name) })
        }
      }
    } catch {
      if (!options.length) throw new Error("Could not read this folder.")
      ctx.ui.toast.show({ message: "Could not read this folder. Select ../ to go back.", variant: "error" })
    }
    if (signal.aborted) return
    const selected = await ctx.ui.dialog.select({
      title: `${mode === "import" ? "Import account" : "Export account"} · ${directory}`,
      placeholder: mode === "import" ? "Filter folders and JSON files…" : "Filter folders…",
      options,
    })
    if (!selected || signal.aborted) return
    const entry = options.find(o => o.value === selected)
    if (!entry) return
    if (selected === directory || !entry.title.endsWith("/")) return selected
    directory = selected
  }
}
