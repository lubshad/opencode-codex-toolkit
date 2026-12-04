import { createEffect, onCleanup } from "solid-js"

export function pollQuotaSignIn(authorizing: () => boolean, refresh: () => void) {
  createEffect(() => {
    if (!authorizing()) return
    const timer = setInterval(refresh, 2_000)
    onCleanup(() => clearInterval(timer))
  })
}
