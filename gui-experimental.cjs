"use strict";
Object.defineProperties(exports, { __esModule: { value: true }, [Symbol.toStringTag]: { value: "Module" } });
const web = require("solid-js/web");
const gui = require("@opencode/plugin/gui");
const solidJs = require("solid-js");
const store = require("solid-js/store");
const rpc = require("@opencode/plugin/rpc");
const quotaRpc = rpc.Rpc.define({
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
const styles = ".codex-usage-trigger {\n  display: inline-flex;\n  max-width: 38vw;\n}\n\n.codex-usage-trigger button,\n.codex-usage-label {\n  min-width: 0;\n  overflow: hidden;\n}\n\n.codex-usage-label {\n  text-overflow: ellipsis;\n  white-space: nowrap;\n}\n\n.codex-usage {\n  inset: var(--codex-usage-top) var(--codex-usage-right) auto auto;\n  box-sizing: border-box;\n  width: min(360px, calc(100vw - 16px));\n  max-height: min(70vh, calc(100vh - var(--codex-usage-top) - 8px));\n  margin: 0;\n  padding: 12px 16px;\n  overflow: auto;\n  border: 1px solid var(--border-base, GrayText);\n  border-radius: 8px;\n  background: var(--surface-raised-base, Canvas);\n  color: var(--text-base, CanvasText);\n  box-shadow: 0 8px 24px rgb(0 0 0 / 20%);\n  font: inherit;\n  font-size: 13px;\n  line-height: 1.45;\n  overflow-wrap: anywhere;\n}\n\n.codex-usage h2,\n.codex-usage h3 {\n  margin: 0;\n  font-weight: 600;\n}\n\n.codex-usage h2 { font-size: 14px; }\n.codex-usage h3 { font-size: inherit; }\n\n.codex-usage-account {\n  display: grid;\n  justify-items: start;\n  gap: 8px;\n  margin-top: 12px;\n  padding-top: 12px;\n  border-top: 1px solid var(--border-weak-base, GrayText);\n}\n\n.codex-usage-row {\n  display: flex;\n  align-items: center;\n  justify-content: space-between;\n  flex-wrap: wrap;\n  gap: 4px 12px;\n  width: 100%;\n}\n\n.codex-usage-window {\n  display: grid;\n  gap: 2px;\n  width: 100%;\n}\n\n.codex-usage-window progress {\n  width: 100%;\n  height: 8px;\n  margin: 3px 0;\n  accent-color: var(--icon-info-base, Highlight);\n}\n\n.codex-usage small {\n  color: var(--text-weak, GrayText);\n  font-size: 11px;\n}\n\n.codex-usage-credits { margin-top: 4px; }\n.codex-usage p { margin: 0; }\n\n.codex-usage-status {\n  display: flex;\n  align-items: center;\n  gap: 6px;\n  margin-top: 8px;\n}\n";
var _tmpl$ = /* @__PURE__ */ web.template(`<progress max=100>`), _tmpl$2 = /* @__PURE__ */ web.template(`<small>Reset at `), _tmpl$3 = /* @__PURE__ */ web.template(`<div class=codex-usage-window><div class=codex-usage-row><strong></strong><span></span></div><div></div><small> · observed `), _tmpl$4 = /* @__PURE__ */ web.template(`<span class=codex-usage-label>`), _tmpl$5 = /* @__PURE__ */ web.template(`<span aria-hidden=true>▾`), _tmpl$6 = /* @__PURE__ */ web.template(`<span class=codex-usage-trigger>`), _tmpl$7 = /* @__PURE__ */ web.template(`<div class=codex-usage-status role=status>`), _tmpl$8 = /* @__PURE__ */ web.template(`<section popover=auto aria-label="Codex Usage"class=codex-usage><h2>Codex Usage`), _tmpl$9 = /* @__PURE__ */ web.template(`<small>Active`), _tmpl$0 = /* @__PURE__ */ web.template(`<small>`), _tmpl$1 = /* @__PURE__ */ web.template(`<p role=status>`), _tmpl$10 = /* @__PURE__ */ web.template(`<div class=codex-usage-account><div class=codex-usage-row><h3></h3></div><div class="codex-usage-row codex-usage-credits"><span>Reset credits: `), _tmpl$11 = /* @__PURE__ */ web.template(`<div class=codex-usage-row><span>Code: <code>`), _tmpl$12 = /* @__PURE__ */ web.template(`<small>Weekly limit unavailable`);
function weeklyWindow(account) {
  return account?.windows.find((window) => window.minutes === 10080);
}
function shortWindow(account) {
  return account.windows.filter((window) => window.minutes < 10080).sort((a, b) => a.minutes - b.minutes)[0];
}
function shortWindowName(minutes) {
  return `${minutes % 60 === 0 ? `${minutes / 60}h` : `${minutes}m`} window`;
}
function resetLabel(reset) {
  if (reset == null) return "Reset time unavailable";
  const minutes = Math.ceil((reset - Date.now()) / 6e4);
  if (minutes <= 0) return "Reset time passed · awaiting update";
  if (minutes < 60) return `Resets in ${minutes}m`;
  const hours = Math.floor(minutes / 60);
  const duration = hours < 24 ? `${hours}h ${minutes % 60}m` : `${Math.floor(hours / 24)}d ${hours % 24}h`;
  return `Resets in ${duration}`;
}
function UsageWindow(props) {
  const remaining = () => props.window.remaining;
  return (() => {
    var _el$ = _tmpl$3(), _el$2 = _el$.firstChild, _el$3 = _el$2.firstChild, _el$4 = _el$3.nextSibling, _el$6 = _el$2.nextSibling, _el$9 = _el$6.nextSibling, _el$0 = _el$9.firstChild;
    web.insert(_el$3, () => props.name);
    web.insert(_el$4, (() => {
      var _c$ = web.memo(() => remaining() == null);
      return () => _c$() ? "Remaining unavailable" : `${remaining()}% remaining`;
    })());
    web.insert(_el$, web.createComponent(solidJs.Show, {
      get when() {
        return remaining() != null;
      },
      get children() {
        var _el$5 = _tmpl$();
        web.effect(() => web.setAttribute(_el$5, "aria-label", `${props.name} quota remaining`));
        web.effect(() => _el$5.value = remaining() ?? 0);
        return _el$5;
      }
    }), _el$6);
    web.insert(_el$6, () => resetLabel(props.window.reset));
    web.insert(_el$, web.createComponent(solidJs.Show, {
      get when() {
        return props.window.reset != null;
      },
      get children() {
        var _el$7 = _tmpl$2();
        _el$7.firstChild;
        web.insert(_el$7, () => new Date(props.window.reset ?? 0).toLocaleString(), null);
        return _el$7;
      }
    }), _el$9);
    web.insert(_el$9, () => props.window.source, _el$0);
    web.insert(_el$9, () => new Date(props.window.observed).toLocaleString(), null);
    return _el$;
  })();
}
const outcomes = {
  reset: "Codex limits reset.",
  nothingToReset: "Nothing to reset.",
  noCredit: "No reset credit available.",
  alreadyRedeemed: "Reset credit already redeemed."
};
const quotaHeader = gui.Plugin.define({
  setup(ctx) {
    const ui = ctx.ui;
    ctx.add(gui.Style, styles);
    ctx.add(gui.Slot, {
      at: "session.header",
      render(input) {
        let trigger;
        let popover;
        const [accounts, setAccounts] = store.createStore([]);
        const [status, setStatus] = solidJs.createSignal("Loading Codex limits…");
        const [pending, setPending] = solidJs.createSignal({});
        const [feedback, setFeedback] = solidJs.createSignal({});
        const [prompts, setPrompts] = solidJs.createSignal({});
        const retryKeys = /* @__PURE__ */ new Map();
        const weeklyRemaining = () => weeklyWindow(accounts.find((account) => account.active))?.remaining;
        const badge = () => {
          const remaining = weeklyRemaining();
          return remaining == null ? "Codex Usage" : `Codex · Weekly ${remaining}% remaining`;
        };
        let current;
        solidJs.createEffect(() => {
          if (!input.active) return;
          const client = input.session.server.client;
          let loading = false;
          let revision = 0;
          const scope = {
            refresh,
            owner: solidJs.getOwner()
          };
          current = scope;
          setAccounts([]);
          setStatus("Loading Codex limits…");
          void refresh();
          const timer = setInterval(refresh, 3e4);
          solidJs.onCleanup(() => {
            current = void 0;
            clearInterval(timer);
            if (popover?.matches(":popover-open")) popover.hidePopover();
          });
          async function refresh(force = false) {
            if (current !== scope || loading && !force) return;
            const request = ++revision;
            loading = true;
            try {
              const result = await client.rpc(quotaRpc).accounts({});
              if (current !== scope || request !== revision) return;
              setAccounts(store.reconcile(result));
              setStatus(result.length ? "" : "No saved ChatGPT accounts");
            } catch {
              if (current !== scope || request !== revision) return;
              setAccounts([]);
              setStatus("Codex limits unavailable");
            } finally {
              if (request === revision) loading = false;
            }
          }
        });
        solidJs.onMount(() => {
          const button = trigger.querySelector("button");
          if (button) {
            button.popoverTargetElement = popover;
            button.setAttribute("aria-label", "Show Codex usage");
          }
        });
        function onPopoverToggle(event) {
          if (event.newState !== "open") return;
          const bounds = trigger.getBoundingClientRect();
          popover.style.setProperty("--codex-usage-top", `${bounds.bottom + 6}px`);
          popover.style.setProperty("--codex-usage-right", `${Math.max(8, innerWidth - bounds.right)}px`);
          void current?.refresh();
        }
        async function updateSignIn(account) {
          if (pending()[account.id]) return;
          const scope = current;
          const rpc2 = input.session.server.client.rpc(quotaRpc);
          setPending((previous) => ({
            ...previous,
            [account.id]: "sign-in"
          }));
          setFeedback((previous) => ({
            ...previous,
            [account.id]: void 0
          }));
          try {
            if (account.state === "confirm") {
              await rpc2.confirm({
                id: account.id,
                identity: account.identity
              });
              setPrompts((previous) => {
                const next = {
                  ...previous
                };
                delete next[account.id];
                return next;
              });
            } else {
              const prompt = await rpc2.connect({
                id: account.id
              });
              setPrompts((previous) => ({
                ...previous,
                [account.id]: prompt
              }));
            }
            await scope?.refresh(true);
          } catch {
            setFeedback((previous) => ({
              ...previous,
              [account.id]: "Could not update Codex sign-in. Try again."
            }));
          } finally {
            setPending((previous) => ({
              ...previous,
              [account.id]: void 0
            }));
          }
        }
        async function useCredit(account) {
          const scope = current;
          if (!scope || pending()[account.id]) return;
          const rpc2 = input.session.server.client.rpc(quotaRpc);
          popover.hidePopover();
          const confirmed = await solidJs.runWithOwner(scope.owner, () => ctx.dialogs.confirm({
            title: "Use a reset credit?",
            description: `Use 1 reset credit to reset Codex limits for ${account.label} now?`,
            confirm: "Use 1 credit",
            danger: true
          }));
          if (current !== scope) return;
          if (!popover.matches(":popover-open")) {
            const button = trigger.querySelector("button");
            button?.focus();
            button?.click();
          }
          if (!confirmed || pending()[account.id]) return;
          const key = retryKeys.get(account.id) ?? crypto.randomUUID();
          retryKeys.set(account.id, key);
          setPending((previous) => ({
            ...previous,
            [account.id]: "credit"
          }));
          setFeedback((previous) => ({
            ...previous,
            [account.id]: void 0
          }));
          try {
            const result = await rpc2.redeem({
              id: account.id,
              identity: account.identity,
              idempotencyKey: key
            });
            setFeedback((previous) => ({
              ...previous,
              [account.id]: outcomes[result.outcome]
            }));
            retryKeys.delete(account.id);
          } catch {
            setFeedback((previous) => ({
              ...previous,
              [account.id]: "Could not confirm the reset. Check the refreshed limits before retrying."
            }));
          } finally {
            await current?.refresh(true);
            setPending((previous) => ({
              ...previous,
              [account.id]: void 0
            }));
          }
        }
        return [(() => {
          var _el$1 = _tmpl$6();
          var _ref$ = trigger;
          typeof _ref$ === "function" ? web.use(_ref$, _el$1) : trigger = _el$1;
          web.insert(_el$1, web.createComponent(ui.Button, {
            variant: "ghost",
            size: "small",
            get children() {
              return [(() => {
                var _el$10 = _tmpl$4();
                web.insert(_el$10, badge);
                return _el$10;
              })(), " ", _tmpl$5()];
            }
          }));
          return _el$1;
        })(), (() => {
          var _el$12 = _tmpl$8();
          _el$12.firstChild;
          web.addEventListener(_el$12, "beforetoggle", onPopoverToggle);
          var _ref$2 = popover;
          typeof _ref$2 === "function" ? web.use(_ref$2, _el$12) : popover = _el$12;
          web.insert(_el$12, web.createComponent(solidJs.For, {
            each: accounts,
            children: (account) => {
              const id = account.id;
              const weekly = () => weeklyWindow(account);
              const short = () => shortWindow(account);
              const prompt = () => account.state === "authorizing" && prompts()[id];
              return (() => {
                var _el$15 = _tmpl$10(), _el$16 = _el$15.firstChild, _el$17 = _el$16.firstChild, _el$20 = _el$16.nextSibling, _el$21 = _el$20.firstChild;
                _el$21.firstChild;
                web.insert(_el$17, () => account.label);
                web.insert(_el$16, web.createComponent(solidJs.Show, {
                  get when() {
                    return account.active;
                  },
                  get children() {
                    return _tmpl$9();
                  }
                }), null);
                web.insert(_el$15, web.createComponent(solidJs.Show, {
                  get when() {
                    return account.description;
                  },
                  get children() {
                    var _el$19 = _tmpl$0();
                    web.insert(_el$19, () => account.description);
                    return _el$19;
                  }
                }), _el$20);
                web.insert(_el$15, web.createComponent(solidJs.Show, {
                  get when() {
                    return ["connect", "reconnect", "authorizing", "confirm"].includes(account.state);
                  },
                  get children() {
                    return web.createComponent(ui.Button, {
                      size: "small",
                      get busy() {
                        return pending()[id] === "sign-in";
                      },
                      onClick: () => void updateSignIn(account),
                      get children() {
                        return web.memo(() => account.state === "confirm")() ? "Confirm account" : account.state === "authorizing" ? "Show sign-in code" : "Connect Codex profile";
                      }
                    });
                  }
                }), _el$20);
                web.insert(_el$15, web.createComponent(solidJs.Show, {
                  get when() {
                    return prompt();
                  },
                  children: (signIn) => (() => {
                    var _el$24 = _tmpl$11(), _el$25 = _el$24.firstChild, _el$26 = _el$25.firstChild, _el$27 = _el$26.nextSibling;
                    web.insert(_el$24, web.createComponent(ui.Button, {
                      size: "small",
                      variant: "ghost",
                      onClick: () => ctx.system.openExternal(signIn().url),
                      children: "Open device sign-in"
                    }), _el$25);
                    web.insert(_el$27, () => signIn().code);
                    return _el$24;
                  })()
                }), _el$20);
                web.insert(_el$15, web.createComponent(solidJs.Show, {
                  get when() {
                    return weekly();
                  },
                  get fallback() {
                    return _tmpl$12();
                  },
                  children: (window) => web.createComponent(UsageWindow, {
                    name: "Weekly",
                    get window() {
                      return window();
                    }
                  })
                }), _el$20);
                web.insert(_el$15, web.createComponent(solidJs.Show, {
                  get when() {
                    return short();
                  },
                  children: (window) => web.createComponent(UsageWindow, {
                    get name() {
                      return shortWindowName(window().minutes);
                    },
                    get window() {
                      return window();
                    }
                  })
                }), _el$20);
                web.insert(_el$21, () => account.resetCredits ?? "N/A", null);
                web.insert(_el$20, web.createComponent(solidJs.Show, {
                  get when() {
                    return web.memo(() => account.state === "linked")() && ((account.resetCredits ?? 0) > 0 || pending()[id] === "credit");
                  },
                  get children() {
                    return web.createComponent(ui.Button, {
                      size: "small",
                      get busy() {
                        return pending()[id] === "credit";
                      },
                      onClick: () => void useCredit({
                        ...account
                      }),
                      get children() {
                        return pending()[id] === "credit" ? "Using credit…" : "Use a reset credit";
                      }
                    });
                  }
                }), null);
                web.insert(_el$15, web.createComponent(solidJs.Show, {
                  get when() {
                    return feedback()[id];
                  },
                  get children() {
                    var _el$23 = _tmpl$1();
                    web.insert(_el$23, () => feedback()[id]);
                    return _el$23;
                  }
                }), null);
                return _el$15;
              })();
            }
          }), null);
          web.insert(_el$12, web.createComponent(solidJs.Show, {
            get when() {
              return status();
            },
            get children() {
              var _el$14 = _tmpl$7();
              web.insert(_el$14, web.createComponent(solidJs.Show, {
                get when() {
                  return status() === "Loading Codex limits…";
                },
                get children() {
                  return web.createComponent(ui.Loader, {
                    size: "small"
                  });
                }
              }), null);
              web.insert(_el$14, status, null);
              return _el$14;
            }
          }), null);
          return _el$12;
        })()];
      }
    });
  }
});
exports.default = quotaHeader;
