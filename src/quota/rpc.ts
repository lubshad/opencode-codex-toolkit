import { Rpc } from "@opencode/plugin/rpc"
import { transferLimit } from "../accounts/transfer"

export type ResetWindow = {
  minutes: number
  remaining: number | null
  reset: number | null
  observed: number
  source: "OpenAI response" | "Codex snapshot" | "Codex CLI"
}

export type QuotaAccount = {
  id: string; label: string; active: boolean; windows: ResetWindow[]
  state: string; description: string; summary?: string; identity: string
  email?: string
  exportable?: boolean
  plan?: string
  workspaceName?: string
  replacementID?: string
  resetCredits: number | null
  creditExpiry?: number | null
  observed?: number
  stale?: boolean
}

export type ReconnectRequest = { id: string; identity: string; attemptLabel: string }
export type ReconnectPlan = { newID: string; label: string; replace: boolean; activate: boolean }

export type MatchRequest = { attemptLabel: string } | { newID: string; sourceID: string }
export type MatchPlan = { newID: string; label: string; oldID?: string; activate?: boolean; skip?: boolean }

export type TokenHistory = {
  today: string
  refreshAfterMs: number
  accounts: {
    id: string
    label: string
    stale: boolean
    days: { date: string; tokens: number }[]
  }[]
}

export type QuotaStatus = { codexAvailable: boolean; accounts: QuotaAccount[]; refreshAfterMs?: number }

const bundle = { type: "string", maxLength: transferLimit } as const
const quotaAccounts = {
  type: "array",
  items: {
    type: "object",
    required: ["id", "label", "active", "windows", "state", "description", "identity"],
    properties: {
      label: { type: "string" },
      id: { type: "string" }, state: { type: "string" },
      description: { type: "string" }, summary: { type: "string" }, identity: { type: "string" },
      email: { type: "string" }, plan: { type: "string" }, workspaceName: { type: "string" },
      exportable: { type: "boolean" },
      active: { type: "boolean" },
      replacementID: { type: "string" },
      observed: { type: "integer" },
      stale: { type: "boolean" },
      resetCredits: { anyOf: [{ type: "integer", minimum: 0 }, { type: "null" }] },
      creditExpiry: { anyOf: [{ type: "integer" }, { type: "null" }] },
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
    history: {
      input: { type: "object", additionalProperties: false },
      output: {
        type: "object", required: ["today", "refreshAfterMs", "accounts"],
        properties: {
          today: { type: "string" }, refreshAfterMs: { type: "integer", minimum: 0 },
          accounts: { type: "array", items: {
            type: "object", required: ["id", "label", "stale", "days"],
            properties: {
              id: { type: "string" }, label: { type: "string" }, stale: { type: "boolean" },
              days: { type: "array", items: {
                type: "object", required: ["date", "tokens"],
                properties: { date: { type: "string" }, tokens: { type: "integer", minimum: 0 } },
              } },
            },
          } },
        },
      },
    },
    accounts: {
      input: { type: "object", additionalProperties: false },
      output: quotaAccounts,
    },
    status: {
      input: {
        type: "object", additionalProperties: false,
        properties: { activeOnly: { type: "boolean" }, includeCreditExpiry: { type: "boolean" },
          manual: { type: "boolean" }, background: { type: "boolean" }, cached: { type: "boolean" } },
      },
      output: {
        type: "object", required: ["codexAvailable", "accounts"], additionalProperties: false,
        properties: { codexAvailable: { type: "boolean" }, accounts: quotaAccounts, refreshAfterMs: { type: "integer", minimum: 0 } },
      },
    },
    matchSignIn: {
      input: { anyOf: [
        { type: "object", required: ["attemptLabel"], additionalProperties: false,
          properties: { attemptLabel: { type: "string", minLength: 1 } } },
        { type: "object", required: ["newID", "sourceID"], additionalProperties: false,
          properties: { newID: { type: "string", minLength: 1 }, sourceID: { type: "string", minLength: 1 } } },
      ] },
      output: { type: "object", required: ["newID", "label"], additionalProperties: false,
        properties: { newID: { type: "string" }, label: { type: "string" }, oldID: { type: "string" },
          activate: { type: "boolean" }, skip: { type: "boolean" } } },
    },
    reconnectPlan: {
      input: { type: "object", required: ["id", "identity", "attemptLabel"], additionalProperties: false,
        properties: { id: { type: "string" }, identity: { type: "string" }, attemptLabel: { type: "string", minLength: 1 } } },
      output: { type: "object", required: ["newID", "label", "replace", "activate"], additionalProperties: false,
        properties: { newID: { type: "string" }, label: { type: "string" }, replace: { type: "boolean" }, activate: { type: "boolean" } } },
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
    exportAccount: {
      input: { type: "object", required: ["id"], additionalProperties: false,
        properties: { id: { type: "string" } } },
      output: { type: "object", required: ["bundle"], properties: { bundle } },
      errors: {
        export_failed: {
          type: "object", required: ["reason"], additionalProperties: false,
          properties: { reason: { enum: ["credential"] } },
        },
      },
    },
    exportAccounts: {
      input: {
        type: "object", required: ["ids"], additionalProperties: false,
        properties: { ids: { type: "array", minItems: 1, uniqueItems: true, items: { type: "string" } } },
      },
      output: { type: "object", required: ["bundle"], properties: { bundle } },
      errors: {
        export_failed: {
          type: "object", required: ["reason"], additionalProperties: false,
          properties: { reason: { enum: ["credential", "size"] } },
        },
      },
    },
  },
  events: { updated: { schema: { type: "object", additionalProperties: false } } },
})
