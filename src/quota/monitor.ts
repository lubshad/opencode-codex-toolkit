import type { Plugin } from "@opencode/plugin"
import type { AccountReadings } from "../accounts/readings"
import { legacyLogin } from "../auth/legacy-codex"

// Primary requests also cover clients with no open quota UI. Long-running
// sessions use the desktop/TUI activity clock against the same readings.
export async function setupQuotaMonitor(ctx: Plugin.Context, readings: AccountReadings) {
  let stopped = false
  let pending: Promise<void> | undefined
  async function check() {
    const [integration, selected] = await Promise.all([
      ctx.integration.get({ integrationID: "openai" }),
      ctx.integration.connection.active("openai"),
    ])
    const now = Date.now()
    await Promise.allSettled(integration.data.connections.map(async account => {
      if (stopped || account.type !== "credential" || account.method !== "oauth" || account.status) return
      const active = selected?.type === "credential" && account.id === selected.id
      if (!readings.due(account.id, active)) return
      const resolve = async () => legacyLogin(await ctx.integration.connection.resolve(account))
      if (active) {
        const login = await resolve()
        if (!stopped && login) await readings.read(account.id, login, false)
      } else {
        await readings.rotation(account.id, now, resolve)
      }
    }))
  }
  await ctx.session.hook("model.request", async event => {
    if (stopped || pending || event.kind !== "primary") return
    pending = check().catch(() => {}).finally(() => { pending = undefined })
  }, { providerID: "openai" })
  return Object.assign(() => { stopped = true }, { idle: () => pending ?? Promise.resolve() })
}
