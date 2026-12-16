// Runs in a supervised local Node process. Only the selected path is passed as an
// argument; backup contents travel through the pipe, never argv or a shell.
const { execFileSync } = require("node:child_process")
const { createInterface } = require("node:readline")
const { readBackup, saveBackup } = require("../accounts/private-backup.ts")
const { transferLimit } = require("../accounts/transfer.ts")

function chooseDestination(multiple) {
  const title = multiple ? "Export accounts" : "Export account"
  const name = multiple ? "openai-accounts.json" : "openai-account.json"
  let program, args
  switch (process.platform) {
    case "darwin":
      program = "/usr/bin/osascript"
      args = ["-e", `try\nreturn POSIX path of (choose file name with prompt "${title}" default name "${name}")\non error number -128\nreturn ""\nend try`]
      break
    case "win32":
      program = "powershell.exe"
      args = ["-NoProfile", "-STA", "-Command", `Add-Type -AssemblyName System.Windows.Forms; $d=New-Object System.Windows.Forms.SaveFileDialog; $d.Filter="Account JSON|*.json"; $d.Title="${title}"; $d.FileName="${name}"; if($d.ShowDialog() -eq "OK"){[Console]::OutputEncoding=[Text.UTF8Encoding]::new($false); [Console]::Write($d.FileName)}`]
      break
    default:
      program = "zenity"
      args = ["--file-selection", "--save", `--title=${title}`, `--filename=${name}`]
  }
  try { return execFileSync(program, args, { encoding: "utf8" }).replace(/\r?\n$/, "") }
  catch (error) {
    if (program === "zenity" && error.status === 1) return ""
    throw error
  }
}

async function main() {
  const [action, path] = process.argv.slice(1)
  if (action === "pick") return chooseDestination(path === "multiple")
  if (action === "read") return readBackup(path)
  if (action !== "write" && action !== "replace") throw Error()
  const input = createInterface({ input: process.stdin, crlfDelay: Infinity })
  const lines = input[Symbol.asyncIterator]()
  try {
    return await saveBackup(path, action === "write" ? "new" : "replace", async () => {
      process.stdout.write("ready\n")
      const bundle = JSON.parse((await lines.next()).value ?? "null")
      if (typeof bundle !== "string" || !bundle || Buffer.byteLength(bundle) > transferLimit) throw Error()
      process.stdout.write("prepared\n")
      if ((await lines.next()).value !== "commit") throw Error()
      return bundle
    })
  } finally { input.close(); process.stdin.pause() }
}

main().then(output => {
  if (["write", "replace"].includes(process.argv[1])) {
    // The streamed save reports completion via exit status, not stdout ordering.
    if (output === "exists") process.exitCode = 3
  } else process.stdout.write(output)
})
  .catch(() => { process.exitCode = 1 })
