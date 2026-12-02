var __defProp = Object.defineProperty;
var __getOwnPropNames = Object.getOwnPropertyNames;
var __getOwnPropDesc = Object.getOwnPropertyDescriptor;
var __hasOwnProp = Object.prototype.hasOwnProperty;
function __accessProp(key) {
  return this[key];
}
var __toCommonJS = (from) => {
  var entry = (__moduleCache ??= new WeakMap).get(from), desc;
  if (entry)
    return entry;
  entry = __defProp({}, "__esModule", { value: true });
  if (from && typeof from === "object" || typeof from === "function") {
    for (var key of __getOwnPropNames(from))
      if (!__hasOwnProp.call(entry, key))
        __defProp(entry, key, {
          get: __accessProp.bind(from, key),
          enumerable: !(desc = __getOwnPropDesc(from, key)) || desc.enumerable
        });
  }
  __moduleCache.set(from, entry);
  return entry;
};
var __moduleCache;
var __returnValue = (v) => v;
function __exportSetter(name, newValue) {
  this[name] = __returnValue.bind(null, newValue);
}
var __export = (target, all) => {
  for (var name in all)
    __defProp(target, name, {
      get: all[name],
      enumerable: true,
      configurable: true,
      set: __exportSetter.bind(all, name)
    });
};

// quota-header.ts
var exports_quota_header = {};
__export(exports_quota_header, {
  default: () => quota_header_default
});
module.exports = __toCommonJS(exports_quota_header);
var import_gui = require("@opencode/plugin/gui");
var import_solid_js = require("solid-js");

// quota-rpc.ts
var import_rpc = require("@opencode/plugin/rpc");
var quotaRpc = import_rpc.Rpc.define({
  id: "opencode-codex-toolkit.quota",
  methods: {
    accounts: {
      input: { type: "object", additionalProperties: false },
      output: {
        type: "array",
        items: {
          type: "object",
          required: ["id", "label", "active", "windows", "state", "description", "identity"],
          properties: {
            label: { type: "string" },
            id: { type: "string" },
            state: { type: "string" },
            description: { type: "string" },
            identity: { type: "string" },
            active: { type: "boolean" },
            resetCredits: { anyOf: [{ type: "integer", minimum: 0 }, { type: "null" }] },
            windows: {
              type: "array",
              items: {
                type: "object",
                required: ["minutes", "remaining", "reset", "observed", "source"],
                properties: {
                  minutes: { type: "number" },
                  reset: { anyOf: [{ type: "number" }, { type: "null" }] },
                  observed: { type: "number" },
                  source: { type: "string" },
                  remaining: { anyOf: [{ type: "number" }, { type: "null" }] }
                }
              }
            }
          }
        }
      }
    },
    redeem: {
      input: {
        type: "object",
        required: ["id", "identity", "idempotencyKey"],
        additionalProperties: false,
        properties: { id: { type: "string" }, identity: { type: "string" }, idempotencyKey: { type: "string", minLength: 1, maxLength: 64 } }
      },
      output: { type: "object", required: ["outcome"], properties: {
        outcome: { type: "string", enum: ["reset", "nothingToReset", "noCredit", "alreadyRedeemed"] }
      } }
    },
    connect: {
      input: { type: "object", required: ["id"], properties: { id: { type: "string" } } },
      output: { type: "object", required: ["url", "code"], properties: { url: { type: "string" }, code: { type: "string" } } }
    },
    confirm: {
      input: { type: "object", required: ["id", "identity"], properties: { id: { type: "string" }, identity: { type: "string" } } },
      output: { type: "object" }
    }
  },
  events: {}
});

// quota-header.ts
function rows(account) {
  const weekly = account.windows.find((window) => window.minutes === 10080);
  const short = account.windows.filter((window) => window.minutes < 10080).sort((a, b) => a.minutes - b.minutes)[0];
  const name = !short ? "Short window" : short.minutes % 60 === 0 ? `${short.minutes / 60}h` : `${short.minutes}m`;
  return [{ name, window: short }, { name: "Weekly", window: weekly }];
}
function countdown(window) {
  if (!window?.reset)
    return "N/A";
  const minutes = Math.ceil((window.reset - Date.now()) / 60000);
  if (minutes <= 0)
    return "awaiting update";
  if (minutes < 60)
    return `${minutes}m`;
  const hours = Math.floor(minutes / 60);
  return hours < 24 ? `${hours}h ${minutes % 60}m` : `${Math.floor(hours / 24)}d ${hours % 24}h`;
}
function quota(window) {
  if (!window)
    return "N/A";
  const remaining = window.remaining == null ? "N/A" : `${window.remaining}%`;
  return `${remaining} · ${countdown(window)}`;
}
var quota_header_default = import_gui.Plugin.define({
  setup(ctx) {
    ctx.add(import_gui.Slot, {
      at: "session.header",
      render(input) {
        const host = document.createElement("span");
        const button = document.createElement("button");
        button.type = "button";
        button.title = "Show Codex account reset times";
        button.style.cssText = "font:inherit;font-size:12px;color:inherit;cursor:pointer;max-width:38vw;overflow:hidden;text-overflow:ellipsis;white-space:nowrap";
        const details = document.createElement("div");
        details.popover = "auto";
        details.setAttribute("aria-label", "Codex account reset times");
        details.style.cssText = "margin:0;padding:14px;border:1px solid GrayText;border-radius:8px;background:Canvas;color:CanvasText;font:13px/1.5 system-ui;max-width:95vw;max-height:70vh;overflow:auto";
        button.popoverTargetElement = details;
        host.append(button, details);
        const confirmation = document.createElement("dialog");
        confirmation.style.cssText = details.style.cssText + ";margin:auto";
        const question = document.createElement("p");
        const cancel = document.createElement("button");
        cancel.textContent = "Cancel";
        cancel.autofocus = true;
        const confirmUse = document.createElement("button");
        confirmUse.textContent = "Use 1 credit";
        confirmUse.style.marginInlineStart = "1em";
        confirmation.setAttribute("aria-label", "Confirm rate-limit reset");
        confirmation.append(question, cancel, confirmUse);
        const content = document.createElement("div");
        details.append(content, confirmation);
        cancel.onclick = () => confirmation.close();
        let accounts = [];
        const pending = new Set;
        const retryKeys = new Map;
        const feedback = new Map;
        const outcomes = {
          reset: "Codex limits reset.",
          nothingToReset: "Nothing to reset.",
          noCredit: "No reset credit available.",
          alreadyRedeemed: "Reset credit already redeemed."
        };
        const prompts = new Map;
        let status = "Loading Codex limits…";
        function paint() {
          const active = accounts.find((account) => account.active);
          button.textContent = active ? [active.label, ...rows(active).map((row) => `${row.name}: ${quota(row.window)}`), `Reset credits: ${active.resetCredits ?? "N/A"}`].join(" · ") : status || "No active ChatGPT account";
          content.replaceChildren();
          for (const account of accounts) {
            const heading = document.createElement("strong");
            heading.style.display = "block";
            heading.textContent = account.label + (account.active ? " · active" : "");
            content.append(heading);
            if (account.description)
              content.append(document.createTextNode(account.description));
            if (["connect", "reconnect", "authorizing", "confirm"].includes(account.state)) {
              const action = document.createElement("button");
              const confirm = account.state === "confirm";
              action.textContent = confirm ? "Confirm account" : account.state === "authorizing" ? "Show sign-in code" : "Connect Codex profile";
              action.onclick = async () => {
                action.disabled = true;
                try {
                  const rpc = input.session.server.client.rpc(quotaRpc);
                  if (confirm)
                    await rpc.confirm({ id: account.id, identity: account.identity });
                  else
                    prompts.set(account.id, await rpc.connect({ id: account.id }));
                  await refresh();
                } catch {
                  status = "Could not update Codex sign-in. Try again.";
                  paint();
                } finally {
                  action.disabled = false;
                }
              };
              content.append(action);
            }
            const prompt = prompts.get(account.id);
            if (prompt && account.state === "authorizing") {
              const link = document.createElement("a");
              link.href = prompt.url;
              link.target = "_blank";
              link.rel = "noopener noreferrer";
              link.textContent = ` Open device sign-in · code: ${prompt.code}`;
              content.append(link);
            } else if (account.state !== "authorizing")
              prompts.delete(account.id);
            for (const row of rows(account)) {
              const line = document.createElement("div");
              const observed = row.window;
              const exact = observed?.reset ? new Date(observed.reset).toLocaleString() : "";
              line.textContent = `${row.name}: ${quota(observed)}${exact ? ` · ${exact}` : ""}`;
              content.append(line);
              if (observed) {
                const note = document.createElement("small");
                note.style.display = "block";
                note.textContent = `${observed.source} · observed ${new Date(observed.observed).toLocaleString()}`;
                content.append(note);
              }
            }
            const credits = document.createElement("div");
            credits.textContent = `Reset credits: ${account.resetCredits ?? "N/A"} `;
            if (account.state === "linked" && (account.resetCredits ?? 0) > 0) {
              const use = document.createElement("button");
              use.textContent = pending.has(account.id) ? "Using credit…" : "Use a reset credit";
              use.disabled = pending.has(account.id);
              use.onclick = () => {
                question.textContent = `Use 1 reset credit to reset Codex limits for ${account.label} now?`;
                const rpc = input.session.server.client.rpc(quotaRpc);
                confirmUse.onclick = async () => {
                  if (!confirmation.open || pending.has(account.id))
                    return;
                  pending.add(account.id);
                  confirmation.close();
                  const key = retryKeys.get(account.id) ?? crypto.randomUUID();
                  retryKeys.set(account.id, key);
                  feedback.delete(account.id);
                  paint();
                  try {
                    const result = await rpc.redeem({ id: account.id, identity: account.identity, idempotencyKey: key });
                    feedback.set(account.id, outcomes[result.outcome]);
                    retryKeys.delete(account.id);
                  } catch {
                    feedback.set(account.id, "Could not confirm the reset. Check the refreshed limits before retrying.");
                  } finally {
                    await refresh(true);
                    pending.delete(account.id);
                    paint();
                  }
                };
                confirmation.showModal();
              };
              credits.append(use);
            }
            content.append(credits);
            const message = feedback.get(account.id);
            if (message) {
              const notice = document.createElement("div");
              notice.setAttribute("role", "status");
              notice.textContent = message;
              content.append(notice);
            }
          }
          if (status)
            content.append(document.createTextNode(status));
        }
        let refresh = async () => {};
        details.addEventListener("beforetoggle", (event) => {
          if (event.newState !== "open")
            return;
          const bounds = button.getBoundingClientRect();
          details.style.inset = `${bounds.bottom + 6}px ${Math.max(8, innerWidth - bounds.right)}px auto auto`;
          refresh();
        });
        import_solid_js.createEffect(() => {
          if (!input.active)
            return;
          const client = input.session.server.client;
          let mounted = true;
          let loading = false;
          let revision = 0;
          accounts = [];
          status = "Loading Codex limits…";
          paint();
          refresh = async (force = false) => {
            if (loading && !force || !mounted)
              return;
            const request = ++revision;
            loading = true;
            try {
              const result = await client.rpc(quotaRpc).accounts({});
              if (!mounted || request !== revision)
                return;
              accounts = result;
              status = accounts.length ? "" : "No saved ChatGPT accounts";
            } catch {
              if (!mounted || request !== revision)
                return;
              status = "Codex limits unavailable";
              accounts = [];
            } finally {
              if (request === revision) {
                loading = false;
                if (mounted)
                  paint();
              }
            }
          };
          refresh();
          const timer = setInterval(refresh, 30000);
          import_solid_js.onCleanup(() => {
            mounted = false;
            clearInterval(timer);
            if (confirmation.open)
              confirmation.close();
            if (details.matches(":popover-open"))
              details.hidePopover();
          });
        });
        return host;
      }
    });
  }
});
