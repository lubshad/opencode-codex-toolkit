import { createEffect, onCleanup } from "solid-js"

export function scheduleQuotaRefresh(authorizing: () => boolean, refresh: () => void) {
  createEffect(() => {
    const timer = setInterval(refresh, authorizing() ? 5_000 : 30_000)
    onCleanup(() => clearInterval(timer))
  })
}
