// Runs in a supervised local Node process. Only the selected path is passed as an
// argument; backup contents travel through the pipe, never argv or a shell.
const { open, rename, unlink } = require("node:fs/promises")
const { randomUUID } = require("node:crypto")
const { execFileSync } = require("node:child_process")
const { dirname, join } = require("node:path")
const limit = 192 * 1024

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
  if (action === "read") {
    const file = await open(path, "r")
    try {
      const stat = await file.stat()
      if (!stat.isFile() || stat.size > limit) throw Error()
      const bytes = Buffer.alloc(limit + 1)
      const { bytesRead } = await file.read(bytes, 0, bytes.length, 0)
      if (bytesRead !== stat.size) throw Error()
      return bytes.toString("utf8", 0, bytesRead)
    } finally { await file.close() }
  }
  if (action !== "write" && action !== "replace") throw Error()
  const chunks = []
  let length = 0
  for await (const chunk of process.stdin) {
    length += chunk.length
    if (length > limit) throw Error()
    chunks.push(chunk)
  }
  if (!length) throw Error()
  const destination = action === "write" ? path : join(dirname(path), "." + randomUUID() + ".tmp")
  let file
  try { file = await open(destination, "wx", 0o600) }
  catch (error) {
    if (action === "write" && error.code === "EEXIST") return "exists"
    throw error
  }
  try {
    try { await file.writeFile(Buffer.concat(chunks)) } finally { await file.close() }
    if (action === "replace") await rename(destination, path)
  } catch (error) {
    await unlink(destination)
    throw error
  }
  return "saved"
}

main().then(output => process.stdout.write(output)).catch(() => { process.exitCode = 1 })
