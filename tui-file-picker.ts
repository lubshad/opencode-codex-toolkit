import type { Plugin } from "@opencode/plugin/tui"
import { readdir } from "node:fs/promises"
import { homedir } from "node:os"
import { dirname, join } from "node:path"

export function browseBackup(ctx: Plugin.Context, mode: "import", signal: AbortSignal, start?: string): Promise<string[] | undefined>
export function browseBackup(ctx: Plugin.Context, mode: "export", signal: AbortSignal, start?: string): Promise<string | undefined>
export async function browseBackup(ctx: Plugin.Context, mode: "import" | "export", signal: AbortSignal, start = homedir()) {
  const importSelected = "import-selected"
  let directory = start
  const checked = new Set<string>()
  let current: string | undefined
  while (!signal.aborted) {
    const parent = dirname(directory)
    const options: { title: string; value: string; disabled?: boolean }[] = []
    if (parent !== directory) options.push({ title: "../", value: parent })
    try {
      const entries = await readdir(directory, { withFileTypes: true })
      for (const entry of entries.sort((a, b) => Number(b.isDirectory()) - Number(a.isDirectory()) || a.name.localeCompare(b.name))) {
        const path = join(directory, entry.name)
        if (entry.isDirectory()) options.push({ title: entry.name + "/", value: path })
        else if (mode === "import" && entry.isFile() && /\.json$/i.test(entry.name))
          options.push({ title: `${checked.has(path) ? "[x]" : "[ ]"} ${entry.name}`, value: path })
      }
      if (mode === "export") options.unshift({ title: "Save here", value: directory })
    } catch {
      if (!options.length) throw new Error("Could not read this folder.")
      ctx.ui.toast.show({ message: "Could not read this folder. Select ../ to go back.", variant: "error" })
    }
    if (mode === "import") options.unshift({ title: `Import selected files (${checked.size})`, value: importSelected, disabled: !checked.size })
    if (signal.aborted) return
    const selected = await ctx.ui.dialog.select({
      title: `${mode === "import" ? "Import accounts" : "Export accounts"} · ${directory}`,
      placeholder: mode === "import" ? "Filter folders and JSON files…" : "Filter folders…",
      options, current,
    })
    if (selected === undefined || signal.aborted) return
    if (mode === "import" && selected === importSelected) return checked.size ? [...checked] : undefined
    const entry = options.find(o => o.value === selected)
    if (!entry) return
    if (selected === directory) return selected
    if (entry.title.endsWith("/")) {
      directory = selected
      current = undefined
    } else {
      if (checked.has(selected)) checked.delete(selected)
      else checked.add(selected)
      current = selected
    }
  }
}
