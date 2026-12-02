import { Rpc } from "@opencode/plugin/rpc"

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

export const quotaRpc = Rpc.define({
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
      },
    },
    redeem: {
      input: { type: "object", required: ["id", "identity", "idempotencyKey"], additionalProperties: false,
        properties: { id: { type: "string" }, identity: { type: "string" }, idempotencyKey: { type: "string", minLength: 1, maxLength: 64 } } },
      output: { type: "object", required: ["outcome"], properties: {
        outcome: { type: "string", enum: ["reset", "nothingToReset", "noCredit", "alreadyRedeemed"] },
      } },
    },
    connect: {
      input: { type: "object", required: ["id"], properties: { id: { type: "string" } } },
      output: { type: "object", required: ["url", "code"], properties: { url: { type: "string" }, code: { type: "string" } } },
    },
    confirm: {
      input: { type: "object", required: ["id", "identity"], properties: { id: { type: "string" }, identity: { type: "string" } } },
      output: { type: "object" },
    },
  },
  events: {},
})
