import { Rpc } from "@opencode/plugin/rpc"
import { transferLimit } from "./account-transfer"
import { passphraseSchema as passphrase } from "./transfer-passphrase"

export type ResetWindow = {
  minutes: number
  remaining: number | null
  reset: number | null
  observed: number
  source: "OpenAI response" | "Codex snapshot" | "Codex CLI"
}

export type QuotaAccount = {
  id: string; label: string; active: boolean; windows: ResetWindow[]
  state: string; description: string; identity: string
  resetCredits: number | null
}

export type QuotaStatus = { codexAvailable: boolean; accounts: QuotaAccount[] }

export type SignInMethod = "browser" | "device"
export type SignInPrompt =
  | { method: "browser"; url: string }
  | { method: "device"; url: string; code: string }

const bundle = { type: "string", maxLength: transferLimit } as const
const quotaAccounts = {
  type: "array",
  items: {
    type: "object",
    required: ["id", "label", "active", "windows", "state", "description", "identity"],
    properties: {
      label: { type: "string" },
      id: { type: "string" }, state: { type: "string" },
      description: { type: "string" }, identity: { type: "string" },
      active: { type: "boolean" },
      resetCredits: { anyOf: [{ type: "integer", minimum: 0 }, { type: "null" }] },
      windows: {
        type: "array",
        items: {
          type: "object",
          required: ["minutes", "remaining", "reset", "observed", "source"],
          properties: {
            minutes: { type: "number" }, reset: { anyOf: [{ type: "number" }, { type: "null" }] },
            observed: { type: "number" }, source: { type: "string" },
            remaining: { anyOf: [{ type: "number" }, { type: "null" }] },
          },
        },
      },
    },
  },
} as const

export const quotaRpc = Rpc.define({
  id: "opencode-codex-toolkit.quota",
  methods: {
    accounts: {
      input: { type: "object", additionalProperties: false },
      output: quotaAccounts,
    },
    status: {
      input: {
        type: "object", additionalProperties: false,
        properties: { activeOnly: { type: "boolean" } },
      },
      output: {
        type: "object", required: ["codexAvailable", "accounts"], additionalProperties: false,
        properties: { codexAvailable: { type: "boolean" }, accounts: quotaAccounts },
      },
    },
    switchAccount: {
      input: { type: "object", required: ["id"], additionalProperties: false, properties: { id: { type: "string" } } },
      output: { type: "object", additionalProperties: false },
    },
    redeem: {
      input: { type: "object", required: ["id", "identity", "idempotencyKey"], additionalProperties: false,
        properties: { id: { type: "string" }, identity: { type: "string" }, idempotencyKey: { type: "string", minLength: 1, maxLength: 64 } } },
      output: { type: "object", required: ["outcome"], properties: {
        outcome: { type: "string", enum: ["reset", "nothingToReset", "noCredit", "alreadyRedeemed"] },
      } },
    },
    connect: {
      input: { type: "object", required: ["id"], additionalProperties: false, properties: {
        id: { type: "string" }, method: { type: "string", enum: ["browser", "device"] },
      } },
      output: { oneOf: [
        { type: "object", required: ["method", "url"], additionalProperties: false, properties: {
          method: { const: "browser" }, url: { type: "string" },
        } },
        { type: "object", required: ["method", "url", "code"], additionalProperties: false, properties: {
          method: { const: "device" }, url: { type: "string" }, code: { type: "string" },
        } },
      ] },
    },
    confirm: {
      input: { type: "object", required: ["id", "identity"], properties: { id: { type: "string" }, identity: { type: "string" } } },
      output: { type: "object" },
    },
    exportAccount: {
      input: { type: "object", required: ["id", "passphrase"], additionalProperties: false,
        properties: { id: { type: "string" }, passphrase } },
      output: { type: "object", required: ["bundle"], properties: { bundle } },
      errors: {
        export_failed: {
          type: "object", required: ["reason"], additionalProperties: false,
          properties: { reason: { enum: ["busy", "credential", "profile", "backup"] } },
        },
      },
    },
    restoreProfile: {
      input: { type: "object", required: ["id", "passphrase", "bundle"], additionalProperties: false,
        properties: { id: { type: "string" }, passphrase, bundle } },
      output: { type: "object", required: ["restored"], properties: { restored: { type: "boolean" } } },
    },
  },
  events: {},
})
