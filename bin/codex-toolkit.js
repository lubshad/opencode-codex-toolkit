#!/usr/bin/env node
import {
  copyFileSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync,
} from "node:fs"
import { homedir } from "node:os"
import { dirname, isAbsolute, join, resolve } from "node:path"
import { fileURLToPath } from "node:url"
import { parseArgs } from "node:util"

const usage = "Usage: opencode-codex-toolkit install-rune [--data-dir <Rune data directory>]"
const packageRoot = fileURLToPath(new URL("../", import.meta.url))

function defaultDataDirectory() {
  switch (process.platform) {
    case "linux": {
      const { XDG_DATA_HOME } = process.env
      const base = XDG_DATA_HOME && isAbsolute(XDG_DATA_HOME) ? XDG_DATA_HOME : join(homedir(), ".local", "share")
      return join(base, "rune-opencode")
    }
    case "darwin":
      return join(homedir(), "Library", "Application Support", "rune-opencode")
    case "win32":
      return join(process.env.APPDATA || join(homedir(), "AppData", "Roaming"), "rune-opencode")
    default:
      throw new Error("Pass --data-dir with the Rune data directory for this platform.")
  }
}

function installRune(dataDirectory) {
  const pkg = JSON.parse(readFileSync(join(packageRoot, "package.json"), "utf8"))
  const companionFiles = pkg.files.filter(file => file.startsWith("rune/"))
  const plugins = join(dataDirectory, "plugins")
  const destination = join(plugins, pkg.name)

  function checkExistingInstallation() {
    const existing = lstatSync(destination, { throwIfNoEntry: false })
    if (!existing) return false

    const matches = existing.isDirectory() && companionFiles.every(file => {
      const installed = join(destination, file.slice("rune/".length))
      return lstatSync(installed, { throwIfNoEntry: false })?.isFile()
        && readFileSync(installed).equals(readFileSync(join(packageRoot, file)))
    })
    if (!matches) {
      throw new Error(`A different companion already exists at ${destination}. Move it out of Rune's plugins directory before reinstalling.`)
    }
    console.log(`Codex Usage is already installed at ${destination}.`)
    return true
  }

  if (checkExistingInstallation()) return

  mkdirSync(plugins, { recursive: true })
  const staging = mkdtempSync(join(plugins, ".codex-toolkit-"))
  const companion = join(staging, "companion")
  try {
    for (const file of companionFiles) {
      const target = join(companion, file.slice("rune/".length))
      mkdirSync(dirname(target), { recursive: true })
      copyFileSync(join(packageRoot, file), target)
    }

    try {
      renameSync(companion, destination)
    } catch (error) {
      // Another installer may have registered the companion while we were copying it.
      if (checkExistingInstallation()) return
      throw error
    }
  } finally {
    rmSync(staging, { recursive: true, force: true })
  }

  console.log(`Installed Codex Usage at ${destination}.`)
}

try {
  const { positionals, values } = parseArgs({
    allowPositionals: true,
    options: {
      "data-dir": { type: "string" },
      help: { type: "boolean", short: "h" },
    },
  })
  if (values.help || positionals.length === 0) {
    console.log(usage)
  } else {
    if (positionals.length !== 1 || positionals[0] !== "install-rune") throw new Error(usage)
    const dataDirectory = values["data-dir"]
    if (dataDirectory === "") throw new Error("--data-dir must be a path.")
    installRune(dataDirectory ? resolve(dataDirectory) : defaultDataDirectory())
    console.log("Open Rune and approve Codex Usage if prompted.")
  }
} catch (error) {
  console.error(error.message)
  process.exitCode = 1
}
