// Runs in a supervised local Node process. Only the selected path is passed as an
// argument; backup contents travel through the pipe, never argv or a shell.
const { execFileSync } = require("node:child_process")
const { backupExists, readBackup, saveBackup } = require("./private-backup.ts")
const { transferLimit } = require("./account-transfer.ts")

function chooseDestination() {
  let program, args
  switch (process.platform) {
    case "darwin":
      program = "/usr/bin/osascript"
      args = ["-e", 'try\nreturn POSIX path of (choose file name with prompt "Export account" default name "openai-account.json")\non error number -128\nreturn ""\nend try']
      break
    case "win32":
      program = "powershell.exe"
      args = ["-NoProfile", "-STA", "-Command", 'Add-Type -AssemblyName System.Windows.Forms; $d=New-Object System.Windows.Forms.SaveFileDialog; $d.Filter="Account JSON|*.json"; $d.FileName="openai-account.json"; if($d.ShowDialog() -eq "OK"){[Console]::OutputEncoding=[Text.UTF8Encoding]::new($false); [Console]::Write($d.FileName)}']
      break
    default:
      program = "zenity"
      args = ["--file-selection", "--save", "--title=Export account", "--filename=openai-account.json"]
  }
  try { return execFileSync(program, args, { encoding: "utf8" }).replace(/\r?\n$/, "") }
  catch (error) {
    if (program === "zenity" && error.status === 1) return ""
    throw error
  }
}

async function main() {
  const [action, path] = process.argv.slice(1)
  if (action === "pick") return chooseDestination()
  if (action === "read") return readBackup(path)
  if (action === "check") return await backupExists(path) ? "exists" : "available"
  if (action !== "write" && action !== "replace") throw Error()
  // Drain stdin even on a collision so Rune can finish writing the pipe.
  const chunks = []
  let length = 0
  for await (const chunk of process.stdin) {
    length += chunk.length
    if (length > transferLimit) throw Error()
    chunks.push(chunk)
  }
  return saveBackup(path, action === "write" ? "new" : "replace", async () => Buffer.concat(chunks, length))
}

main().then(output => process.stdout.write(output)).catch(() => { process.exitCode = 1 })
