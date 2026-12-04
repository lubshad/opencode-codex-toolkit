# opencode-codex-toolkit

An OpenCode V2 plugin that retries capped OpenAI requests with another saved ChatGPT sign-in, shows Codex quota in the desktop session header, and generates images using the active sign-in’s included Codex usage.

## Installation

Add the package to your **global** `~/.config/opencode/opencode.json`. One entry loads both the server plugin and the desktop badge. Merge it into your existing `plugins` array; if you already use a local checkout, replace that entry.

```json
{
  "$schema": "https://opencode.ai/config.json",
  "plugins": ["opencode-codex-toolkit@0.2.3"]
}
```

The plugin has been tested on Linux with OpenCode 2.4.3. For quota and image features, install the [Codex CLI](https://developers.openai.com/codex/cli/) on the **OpenCode server** and make sure `codex` is on the server process’s `PATH`. Account rotation only needs saved ChatGPT sign-ins.

**Verify installation:** Open a session in OpenCode Desktop and click **Codex Usage** in the session header. If the server can't find the Codex CLI, the popover shows installation instructions. Once Codex is available, the popover reads **No saved ChatGPT accounts** until you add a sign-in.

## Link a Codex profile

1. Save your ChatGPT sign-in under **Connect → OpenAI** in OpenCode.
2. Click the quota badge in the session header, then choose **Sign in with browser** next to the sign-in. Finish signing in to ChatGPT in your browser. No code is needed when the browser can reach the Codex sign-in callback on the OpenCode server.
3. If the server is remote or the browser can't reach the callback, choose **Use a device code** (or **Switch to device code** if browser sign-in is already in progress). Follow **Open device sign-in** and enter the displayed code.
4. Back in OpenCode, verify the email and workspace, then click **Confirm account**. Repeat for each sign-in you want to use for quotas or images.

Each sign-in gets a separate profile under `~/.local/share/opencode-codex-toolkit/profiles/` on the server. Removing a saved OpenAI credential from OpenCode also cleans up its plugin-managed profile and cooldown record.

## Move a linked account

1. In **Codex Usage**, open **⋯** next to a linked ChatGPT account and select **Export account with Codex profile**. Choose and confirm a passphrase of 6 to 256 characters and save the encrypted `.codex-account` file.
2. On the destination, open **Codex Usage → Import account**, choose the backup, and enter its passphrase. Import is available even if no accounts are saved.
3. Import applies the exported name and selects the imported OpenAI account for future chat requests across the destination server’s sessions. Verify the restored email and workspace, then select **Confirm account**. If Codex can't verify the restored login, sign in again using browser or device code.

When exporting again, confirming replacement in the save dialog replaces the previous backup. Importing again explicitly applies the latest backup’s name and selects its credential; older saved credentials may remain in OpenCode. Backups contain a snapshot of sign-in tokens, not a new login. If chat reports **“Encountered invalidated oauth token for user”**, sign in to ChatGPT again through OpenCode on the destination. Linking the separate Codex profile does not repair the chat token.

The file contains just that OpenCode sign-in and its Codex login, not sessions or quota history. Treat it as sensitive and keep the passphrase separate. Use it to move an account, not to keep the same copied login running on two servers; refreshing tokens on one may invalidate the other. Transfer requires HTTPS or a loopback connection, and supports OpenCode ChatGPT browser, headless, and token-sharing sign-ins with a confirmed, file-backed Codex profile. When connected to a remote server, the file is saved on the device running OpenCode Desktop.

## Read the quota badge

To change the active sign-in, open **⋯ → Switch to this account** on an inactive account. OpenCode confirms the switch with a toast and uses the selected account for future requests across sessions on the server. Switching does not require a linked Codex profile.

The header shows the active account name and the shortest quota window with a reading, such as **Codex · Personal · 5h 100%**. If no quota reading is available, it still shows the account name. Click the badge to open **Codex Usage**, where you can see the active account and other saved accounts, usage bars for reported limits, reset countdowns and exact reset times, and when each reading was observed. The desktop checks every 30 seconds while the session is active; the server caches readings for up to five minutes.

If a linked account has reset credits, select **Use a reset credit**, check the account label, then choose **Use 1 credit** to redeem one. If the outcome is unclear, check the refreshed limits before trying again. Automatic rotation does not redeem credits.

## What happens when an account hits a cap?

Rotation applies to ChatGPT token-sharing sign-ins making requests to `https://api.openai.com/v1/responses`. The plugin checks HTTP errors and errors sent inside an HTTP 200 response stream for these usage-cap codes:

- `subscription_sharing_usage_limit_exceeded`
- `subscription_sharing_workplace_individual_usage_limit_exceeded`
- `usage_limit_reached`

If the provider reports a cap before output starts, the plugin silently replays the same request with the next eligible saved ChatGPT sign-in. No confirmation or resend is needed. The capped sign-in stays on cooldown until the reported reset (or `Retry-After`), or for five minutes if neither is available. Each account is tried at most once per request. Once output or tool work has started, the plugin passes the stream through without replaying it. **The active sign-in changes across sessions** on that OpenCode server. A linked Codex profile is not required for rotation.

Rotation uses the last confirmed Codex readings without making a quota request. It skips accounts with an exhausted window. Among accounts with at least 10% left in every known window, it prefers the one whose most depleted window resets soonest, then the one with more remaining quota. Accounts without a usable reading come before accounts below 10%, and ties keep OpenCode's account order.

If no eligible sign-in remains, the plugin stops the retry and posts **No available ChatGPT account after reaching the usage cap**, with the earliest reported reset if known. Submit the request again once an account is available. A generic HTTP 429 without a recognized cap code does not trigger rotation.

## Generate or edit an image

With a confirmed Codex profile active, ask in a session:

> Generate a watercolor image of a lighthouse at dusk and save it to `art/lighthouse.png`.

The `generate_image` tool starts a background job. Wait for the session message containing **Saved image:** and the final path, or an error. There is no need to poll or resubmit.

| Input | Behavior |
| --- | --- |
| `prompt` | Required. Describe the image or the edit to make. |
| `images` | Optional. Supply 1–8 reference images as server-local paths or HTTP(S) URLs. PNG, JPEG, WebP and GIF are supported, up to 20 MiB each. |
| `path` | Optional. Relative paths resolve from the session directory; absolute paths are also accepted. The final extension follows the actual image format. An existing file at the final path is replaced. |

Omit `model`: the linked profile selects its native image model. Without `path`, the result is saved under `~/.local/share/opencode/disk-tmp/opencode/images/<session-id>/<job-id>/` on the server. Generation requires verifiable included Codex usage and will not start if the plugin cannot rule out spending usage credits.

## Troubleshooting

| Symptom | What to check |
| --- | --- |
| No badge | Open a **desktop session** and check that the package is listed in the global OpenCode config. The plugin has no terminal badge. |
| **No saved ChatGPT accounts** | Save a ChatGPT sign-in under **Connect → OpenAI**. An API key does not count as a saved ChatGPT sign-in. |
| Browser sign-in doesn't return to Codex | If the browser and OpenCode server are on different machines, use a device code. If they are on the same machine, try **Reopen browser sign-in** or switch to a device code. |
| Codex sign-in fails or expires | Verify that `codex --version` works in the OpenCode server’s environment, then retry either sign-in method. |
| A quota window shows `N/A` | Check that the profile is confirmed. A missing window, percentage, or reset time means Codex did not report that value; it does not mean zero quota. |
| Images stop working after a switch | Open the badge and check the newly active sign-in. Image generation needs that sign-in’s own confirmed profile, available included usage, and image access on its plan. |

## Build and inspect the package

From a source checkout with npm and Bun installed:

```sh
npm ci
npm run build
npm pack --dry-run
```

[`index.ts`](./index.ts) registers the server features and builds to `dist/index.js`. [`quota-header.tsx`](./quota-header.tsx) implements the desktop badge and builds to `dist/gui-experimental.cjs`. [`quota-rpc.ts`](./quota-rpc.ts) defines the contract between them. The pack command runs the build again via `prepack`; check its file list for both bundles. Users installing the packaged plugin do not need Bun.
