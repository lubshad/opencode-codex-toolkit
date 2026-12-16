#!/usr/bin/env node
import {
  copyFileSync, lstatSync, mkdirSync, readFileSync, realpathSync, renameSync, rmSync,
} from "node:fs"
import { homedir } from "node:os"
import { dirname, isAbsolute, join, resolve, sep } from "node:path"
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

  mkdirSync(plugins, { recursive: true })
  // Only one installer can stage or swap this companion at a time.
  const staging = join(plugins, ".codex-toolkit-install")
  try {
    mkdirSync(staging)
  } catch (error) {
    if (error.code === "EEXIST") {
      throw new Error(`A Codex Usage installation is already in progress or was interrupted: ${staging}`)
    }
    throw error
  }
  const companion = join(staging, "companion")
  const previous = join(staging, "previous")
  let keepStaging = false
  try {
    const existing = lstatSync(destination, { throwIfNoEntry: false })
    const manifest = join(destination, "plugin.toml")
    if (existing && (
      !existing.isDirectory() ||
      !lstatSync(manifest, { throwIfNoEntry: false })?.isFile() ||
      !/^\s*id\s*=\s*(['"])opencode-codex-toolkit\1\s*(?:#.*)?$/m.test(readFileSync(manifest, "utf8"))
    )) {
      throw new Error(`Refusing to replace a directory or file that is not the Codex Usage companion: ${destination}`)
    }

    const matches = existing && companionFiles.every(file => {
      const installed = join(destination, file.slice("rune/".length))
      return lstatSync(installed, { throwIfNoEntry: false })?.isFile()
        && readFileSync(installed).equals(readFileSync(join(packageRoot, file)))
    })
    if (matches) {
      console.log(`Codex Usage is already installed at ${destination}.`)
      return
    }

    if (existing) {
      const installedPath = realpathSync(destination)
      const sourcePath = realpathSync(packageRoot)
      if (sourcePath === installedPath || sourcePath.startsWith(installedPath + sep)) {
        throw new Error(`The install location contains the toolkit running this installer: ${destination}`)
      }
    }

    for (const file of companionFiles) {
      const target = join(companion, file.slice("rune/".length))
      mkdirSync(dirname(target), { recursive: true })
      copyFileSync(join(packageRoot, file), target)
    }

    if (existing) renameSync(destination, previous)
    try {
      renameSync(companion, destination)
    } catch (error) {
      if (existing) {
        try {
          renameSync(previous, destination)
        } catch (restoreError) {
          keepStaging = true
          throw new Error(`Could not install Codex Usage: ${error.message}. Could not restore the previous installation: ${restoreError.message}. It remains at ${previous}.`)
        }
      }
      throw error
    }

    console.log(`${existing ? "Updated" : "Installed"} Codex Usage at ${destination}.`)
  } finally {
    if (!keepStaging) rmSync(staging, { recursive: true, force: true })
  }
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
    console.log("Open or restart OpenCode Dev or Rune and approve Codex Usage if prompted.")
  }
} catch (error) {
  console.error(error.message)
  process.exitCode = 1
}
