// rune-file-bridge.cjs
var rune_file_bridge_default = `// Runs in a supervised local Node process. Only the selected path is passed as an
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
      args = ["-e", 'try\\nreturn POSIX path of (choose file name with prompt "Export account" default name "openai-account.json")\\non error number -128\\nreturn ""\\nend try']
      break
    case "win32":
      program = "powershell.exe"
      args = ["-NoProfile", "-STA", "-Command", 'Add-Type -AssemblyName System.Windows.Forms; $d=New-Object System.Windows.Forms.SaveFileDialog; $d.Filter="Account JSON|*.json"; $d.FileName="openai-account.json"; if($d.ShowDialog() -eq "OK"){[Console]::OutputEncoding=[Text.UTF8Encoding]::new($false); [Console]::Write($d.FileName)}']
      break
    default:
      program = "zenity"
      args = ["--file-selection", "--save", "--title=Export account", "--filename=openai-account.json"]
  }
  try { return execFileSync(program, args, { encoding: "utf8" }).replace(/\\r?\\n$/, "") }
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
`;

// chatgpt-method.ts
function chatGPTMethod(value) {
  return value === "chatgpt-token-sharing" || value === "chatgpt-browser" || value === "chatgpt-headless";
}

// account-transfer.ts
var transferLimit = 192 * 1024;
var object = (value) => !!value && typeof value === "object" && !Array.isArray(value);
var text = (value) => typeof value === "string" && value.length > 0;
function transferEntry(entry) {
  if (!object(entry) || entry.integrationID !== "openai" || !text(entry.id) || !text(entry.label) || typeof entry.active !== "boolean")
    throw new Error("Invalid OpenCode credential entry.");
  const value = entry.value;
  if (!object(value) || value.type !== "oauth" || !chatGPTMethod(value.methodID) || !text(value.access) || !text(value.refresh) || typeof value.expires !== "number" || !Number.isSafeInteger(value.expires) || value.metadata !== undefined && !object(value.metadata))
    throw new Error("Unsupported OpenCode sign-in.");
  return {
    id: entry.id,
    integrationID: "openai",
    label: entry.label,
    active: entry.active,
    value: {
      type: "oauth",
      methodID: value.methodID,
      access: value.access,
      refresh: value.refresh,
      expires: value.expires,
      ...object(value.metadata) ? { metadata: value.metadata } : {}
    }
  };
}
function parseTransfer(bundle) {
  const entries = JSON.parse(bundle);
  if (!Array.isArray(entries) || entries.length !== 1)
    throw new Error("Expected one account.");
  return transferEntry(entries[0]);
}

// export-errors.ts
var inactiveImportRequired = "Select a ChatGPT sign-in first so OpenCode can keep the imported older sign-in inactive.";

// account-workflows.ts
async function importAccount(credentialClient, accounts, bundle, signal) {
  let account;
  try {
    account = parseTransfer(bundle);
  } catch {
    throw new Error("Choose an OpenCode JSON export containing one ChatGPT account.");
  }
  const options = { signal };
  const existing = await accounts().catch(() => {
    throw new Error("Could not check accounts on the destination server.");
  });
  if (existing.some((row) => row.id === account.id))
    throw new Error("The source account is already on this server.");
  const older = account.value.methodID !== "chatgpt-browser";
  if (older && !existing.some((row) => row.active))
    throw new Error(inactiveImportRequired);
  const credential = await credentialClient.create({
    id: account.id,
    integrationID: "openai",
    label: account.label,
    value: account.value,
    activate: false
  }, options).catch(() => {
    throw new Error("OpenCode could not save the imported sign-in.");
  });
  await credentialClient.update({ credentialID: credential.id, label: account.label }, options).catch(() => {
    throw new Error("Sign-in imported, but its name could not be updated. Check the saved account before continuing.");
  });
  if (older)
    return credential.active ? "relinkActive" : "relink";
  await credentialClient.activate({ credentialID: credential.id }, options).catch(() => {
    throw new Error("Sign-in imported, but could not be selected for chat. Select it from Codex Usage and try again.");
  });
  return "imported";
}
async function replaceAccount(credentialClient, accounts, oldID, confirmed, signal) {
  const options = { signal };
  const latest = await accounts();
  const old = latest.find((row) => row.id === oldID);
  if (!old || old.id === confirmed.id || old.identity !== confirmed.identity || old.replacementID !== confirmed.id || !latest.some((row) => row.id === confirmed.id && row.identity === confirmed.identity)) {
    throw new Error("Replacement changed.");
  }
  await credentialClient.update({ credentialID: confirmed.id, label: old.label }, options);
  if (old.active)
    await credentialClient.activate({ credentialID: confirmed.id }, options);
  await credentialClient.remove({ credentialID: old.id }, options);
}

// browser-sign-in.ts
async function beginBrowserSignIn(oauth, label, signal) {
  const { data } = await oauth.connect({
    integrationID: "openai",
    methodID: "chatgpt-browser",
    ...label ? { label: `${label} (browser)` } : {}
  }, { signal });
  const attempt = { integrationID: "openai", attemptID: data.attemptID };
  let status = "pending";
  let cancelled = false;
  let checking;
  let submitting;
  function check() {
    if (cancelled || status !== "pending")
      return Promise.resolve(status);
    checking ??= oauth.status(attempt, { signal }).then(({ data }) => {
      status = data.status;
      return status;
    }).finally(() => {
      checking = undefined;
    });
    return checking;
  }
  async function complete(code) {
    await checking?.catch(() => {});
    let redirectRejected = false;
    if (status === "pending" && !cancelled) {
      signal?.throwIfAborted();
      try {
        await oauth.complete({ ...attempt, code: code.trim() }, { signal });
      } catch {
        signal?.throwIfAborted();
        redirectRejected = true;
      }
    }
    return { status: await check(), redirectRejected };
  }
  return {
    url: data.url,
    paste: data.paste,
    status() {
      return submitting ? submitting.then((result) => result.status) : check();
    },
    submit(code) {
      submitting ??= complete(code).finally(() => {
        submitting = undefined;
      });
      return submitting;
    },
    watch(onStatus, onError) {
      let stopped = false;
      let timer;
      const active = () => !stopped && !cancelled && !signal?.aborted && status === "pending";
      async function tick() {
        if (!active())
          return;
        try {
          const result = await (submitting ? submitting.then((value) => value.status) : check());
          if (!stopped && !cancelled && !signal?.aborted)
            onStatus(result);
        } catch {
          if (active())
            onError?.();
        }
        if (active())
          timer = setTimeout(tick, 2000);
      }
      if (active())
        timer = setTimeout(tick, 2000);
      return () => {
        stopped = true;
        clearTimeout(timer);
      };
    },
    async cancel() {
      if (cancelled)
        return;
      cancelled = true;
      if (status === "pending")
        await oauth.cancel(attempt).catch(() => {});
    }
  };
}

// rune-workflows.ts
module.exports = { fileBridge: rune_file_bridge_default, importAccount, replaceAccount, beginBrowserSignIn };
