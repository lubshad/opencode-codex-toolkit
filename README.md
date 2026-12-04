# opencode-codex-toolkit

An OpenCode V2 plugin that retries capped OpenAI requests with another saved ChatGPT sign-in, shows Codex quota in the desktop session header, and generates images using the active sign-in’s included Codex usage.

## Installation

Add the package to your **global** `~/.config/opencode/opencode.json`. One entry loads both the server plugin and the desktop badge. Merge it into your existing `plugins` array; if you already use a local checkout, replace that entry.

```json
{
  "$schema": "https://opencode.ai/config.json",
  "plugins": ["opencode-codex-toolkit@0.4.0"]
}
```

## Add or migrate an account

Open **Codex Usage → Add account** in a desktop session and finish signing in through the browser. If the browser cannot reach localhost, return to the **Connect › OpenAI** dialog, expand **Signing in from another device?**, and submit the full redirect URL. After **Account added** appears, check the email, plan and usage in the popover. Closing the dialog cancels a pending attempt and leaves existing sign-ins saved.

The same OpenCode credential is used for chat, quota, reset credits and image generation. No Codex CLI, second login or linked profile is required. Existing Codex browser credentials work immediately. Older token-sharing and device-code credentials show **Reconnect** and are excluded from automatic rotation.

To migrate an older account, select **Reconnect** on its row and sign in to the intended workspace. The native OAuth flow may select the signed-in account. Once a single verified browser account matches the old identity, choose **Verify and replace old sign-in**. Check the email and workspace in the confirmation before removing the older credential. If they do not match, the old credential stays saved. When there is no known identity to compare, manage the old sign-in manually in OpenCode after verification.

## Read and switch accounts

The badge shows the active sign-in and its shortest reported window. The popover shows remaining usage, reset times and available reset credits. Usage is read from the Codex usage endpoint and cached for five minutes. A missing window is not an exhausted window. Choose **⋯ → Switch to this account** to change the active sign-in across sessions on this server.

To redeem a reset credit, choose **Use a reset credit** and confirm the account. If the outcome is unclear, check the refreshed limits before trying again. Automatic rotation never redeems credits.

## Move a saved sign-in

Choose **⋯ → Export account** on the account you want to move. The JSON file contains only that sign-in and works with `opencode auth import <file>`. On the destination you can also choose **Import account** and select a native OpenCode JSON export containing one ChatGPT account. Browser imports select the imported sign-in for chat. Older encrypted `.codex-account` files are no longer supported; export the account again from its source. Transfer requires HTTPS or loopback. The file contains live tokens: refreshing the same copied login on two servers can invalidate it.

## When an account hits a cap

On the Codex Responses endpoint the plugin checks HTTP errors, the start of streamed responses, and early WebSocket frames for recognized subscription usage caps. It activates another eligible browser sign-in and lets OpenCode rebuild the request with the new workspace headers. It does not replay after output or tool work begins. Generic HTTP 429s do not trigger a switch.

Rotation skips known exhausted accounts and uses cooldowns until the reported reset, or five minutes if none was supplied. Among accounts with at least 10% headroom in every known window it favors the limiting window that resets soonest. Unknown quota comes before low headroom. If no eligible account remains, the error includes the earliest known reset.

## Generate or edit an image

With a Codex browser sign-in active, ask in a session:

> Generate a watercolor image of a lighthouse at dusk and save it to `art/lighthouse.png`.

The `generate_image` tool starts a background job. Wait for the session message containing **Saved image:** and the final path, or an error. There is no need to poll or resubmit.

| Input | Behavior |
| --- | --- |
| `prompt` | Required. Describe the image or the edit to make. |
| `images` | Optional. Supply 1–8 reference images as server-local paths or HTTP(S) URLs. PNG, JPEG, WebP and GIF are supported, up to 20 MiB each. |
| `path` | Optional. Relative paths resolve from the session directory; absolute paths are also accepted. The final extension follows the actual image format. An existing file at the final path is replaced. |

Omit `model`: the plugin uses `gpt-image-2` with the active browser credential. Without `path`, the result is saved under `~/.local/share/opencode/disk-tmp/opencode/images/<session-id>/<job-id>/` on the server. Generation requires verifiable included Codex usage and will not start if the plugin cannot rule out spending usage credits.

## Troubleshooting

| Symptom | What to check |
| --- | --- |
| No badge | Open a **desktop session** and check that the package is listed in the global OpenCode config. The plugin has no terminal badge. |
| **No saved ChatGPT accounts** | Choose **Add account** in the popover. |
| Browser callback cannot reach the server | In the sign-in dialog, expand **Signing in from another device?** and submit the redirect URL before the sign-in expires. |
| Account shows **Reconnect** | Sign in with Codex browser (legacy). Other methods cannot supply all plugin features. |
| Image generation unavailable | Check the active account’s included quota, credit settings and image entitlement. |

## Build and inspect the package

From a source checkout with npm and Bun installed:

```sh
npm ci
npm run build
npm pack --dry-run
```

[`index.ts`](./index.ts) registers the server features and builds to `dist/index.js`. [`quota-header.tsx`](./quota-header.tsx) implements the desktop badge and builds to `dist/gui-experimental.cjs`. [`quota-rpc.ts`](./quota-rpc.ts) defines the contract between them. The pack command runs the build again via `prepack`; check its file list for both bundles. Users installing the packaged plugin do not need Bun.
