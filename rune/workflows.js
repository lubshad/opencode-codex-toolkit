// dist/rune-file-bridge.cjs
var rune_file_bridge_default = 'var w=(e,t,r)=>()=>{if(e)try{t=e(e=0)}catch(n){r=[n]}if(r)throw r[0];return t};var s=196608;var f=()=>{};async function m(e){let t=await a.open(e,"r");try{let r=await t.stat();if(!r.isFile()||r.size>s)throw l();let n=Buffer.alloc(s+1),{bytesRead:o}=await t.read(n,0,n.length,0);if(o!==r.size)throw l();return n.toString("utf8",0,o)}finally{await t.close()}}async function g(e){return a.lstat(e).then(()=>!0,(t)=>{if(t.code==="ENOENT")return!1;throw t})}async function b(e,t,r,n){n?.throwIfAborted();let o=t==="new"?e:c.join(c.dirname(e),`.${h.randomUUID()}.tmp`),u=await a.open(o,"wx",384).catch((i)=>{if(t==="new"&&i.code==="EEXIST")return;throw p()});if(!u)return"exists";try{try{let i=await r(),d=Buffer.byteLength(i);if(!d||d>s)throw l();await u.writeFile(i,{signal:n}).catch(()=>{throw p()})}finally{await u.close()}if(n?.throwIfAborted(),t==="replace")await a.rename(o,e).catch(()=>{throw p()});return"saved"}catch(i){throw await a.rm(o,{force:!0}).catch(()=>{}),i}}var h,a,c,l=()=>Error("Invalid account backup."),p=()=>Error("Could not save the backup. Choose a new file in a writable folder.");var y=w(()=>{f();h=require("node:crypto"),a=require("node:fs/promises"),c=require("node:path")});var{execFileSync:k}=require("node:child_process");y();f();function E(){let e,t;switch(process.platform){case"darwin":e="/usr/bin/osascript",t=["-e",`try\nreturn POSIX path of (choose file name with prompt "Export account" default name "openai-account.json")\non error number -128\nreturn ""\nend try`];break;case"win32":e="powershell.exe",t=["-NoProfile","-STA","-Command",\'Add-Type -AssemblyName System.Windows.Forms; $d=New-Object System.Windows.Forms.SaveFileDialog; $d.Filter="Account JSON|*.json"; $d.FileName="openai-account.json"; if($d.ShowDialog() -eq "OK"){[Console]::OutputEncoding=[Text.UTF8Encoding]::new($false); [Console]::Write($d.FileName)}\'];break;default:e="zenity",t=["--file-selection","--save","--title=Export account","--filename=openai-account.json"]}try{return k(e,t,{encoding:"utf8"}).replace(/\\r?\\n$/,"")}catch(r){if(e==="zenity"&&r.status===1)return"";throw r}}async function v(){let[e,t]=process.argv.slice(1);if(e==="pick")return E();if(e==="read")return m(t);if(e==="check")return await g(t)?"exists":"available";if(e!=="write"&&e!=="replace")throw Error();let r=[],n=0;for await(let o of process.stdin){if(n+=o.length,n>s)throw Error();r.push(o)}return b(t,e==="write"?"new":"replace",async()=>Buffer.concat(r,n))}v().then((e)=>process.stdout.write(e)).catch(()=>{process.exitCode=1});\n';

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

// reset-credit.ts
function resetCreditAttempts(scopes, createKey) {
  return async (scope, { id, identity }, send) => {
    let keys = scopes.get(scope);
    if (!keys)
      scopes.set(scope, keys = new Map);
    const subject = JSON.stringify([id, identity]);
    const idempotencyKey = keys.get(subject) ?? createKey();
    keys.set(subject, idempotencyKey);
    const { outcome } = await send({ id, identity, idempotencyKey });
    if (outcome !== "reset" && outcome !== "nothingToReset" && outcome !== "noCredit" && outcome !== "alreadyRedeemed") {
      throw new Error("Unknown reset outcome");
    }
    if (keys.get(subject) === idempotencyKey)
      keys.delete(subject);
    return outcome;
  };
}

// rune-workflows.ts
module.exports = { fileBridge: rune_file_bridge_default, importAccount, replaceAccount, beginBrowserSignIn, resetCreditAttempts };
