# OpenCode Codex Toolkit

`opencode-codex-toolkit` brings **Codex Usage** to OpenCode V2. See what quota you have left, manage saved ChatGPT sign-ins, and keep working when an eligible account hits its subscription cap.

**Available in Rune, Electron Desktop, and the TUI.** The Rune native companion is included in the npm package.

[npm package](https://www.npmjs.com/package/opencode-codex-toolkit) · [Developer README](https://github.com/lubshad/opencode-codex-toolkit/blob/main/docs/development/README.md) · [AI discovery index](https://github.com/lubshad/opencode-codex-toolkit/blob/main/llms.txt)

## What you can do

- **[Compare monthly token usage](#token-usage-sidebar).** Open the desktop sidebar to see daily charts, account totals and estimated API costs for a selected model.
- **[See quota at a glance](#read-quota-and-switch-accounts).** Check the active account, remaining quota, reset times, and available reset credits.
- **[Manage and back up accounts](#manage-saved-accounts).** Add, reconnect, switch, rename, or remove sign-ins. Export selected accounts to one JSON file and import one or more backups at once.
- **[Continue after a Codex cap](#when-an-account-hits-a-cap).** Switch to another eligible sign-in and retry supported requests when a recognized cap arrives before output starts.
- **[Synchronize 5-hour cycles](#synchronized-5-hour-warming).** Warm all eligible Codex browser sign-ins together on the first primary OpenAI message of each 5-hour cycle so their windows reset at the same time.
- **[Generate and edit images](#generate-or-edit-an-image).** Ask for an image or provide references for an edit. The `generate_image` tool uses included Codex usage and reports the saved file path.

**Codex Usage sidebar** · Monthly usage and estimated API costs for six sample accounts in Rune.

![Codex Usage sidebar in Rune with a monthly token breakdown, daily charts and estimated costs for six sample accounts.](https://raw.githubusercontent.com/lubshad/opencode-codex-toolkit/main/docs/images/codex-usage-sidebar.png)

**Codex Usage popover** · Remaining quota, reset times and reset credits.

![Codex Usage in OpenCode Desktop, showing quota windows and reset credits with account details masked.](https://raw.githubusercontent.com/lubshad/opencode-codex-toolkit/main/docs/images/codex-usage-popover.png)

## Install from npm

Use OpenCode V2 with the [server and Desktop plugin APIs](https://opencode.ai/docs/build/plugins). Add `opencode-codex-toolkit` to `plugins` in your **global** `~/.config/opencode/opencode.json` (or `opencode.jsonc`). Merge it into the existing array, replacing any entry for a local checkout of the same plugin.

```json
{
  "$schema": "https://opencode.ai/config.json",
  "plugins": ["opencode-codex-toolkit"]
}
```

OpenCode resolves the package from npm. One entry loads the server, Electron, and TUI components; you do not need to run `npm install` in your project or install Bun or the Codex CLI. Rune needs the separate companion below.

- **Terminal (TUI):** Run `opencode`, then type **`/codex`**. Use **↑/↓** to select an account and **Enter** to view quota bars, reset times, and account actions.
- **Desktop (Electron):** Open the **Codex Usage** badge in the session header.
- **Desktop (Rune):** Install the [native companion](#opencode-rune), then open the **Codex Usage** badge or run **`/codex`** in a session.

Open **⋯ → Add account** if you need a compatible sign-in. In Rune and Electron Desktop, **Add account** is shown directly when no accounts are saved. Use **Codex browser (legacy)** (`chatgpt-browser`), not an OpenAI API key, device-code sign-in, or token-sharing sign-in.

## OpenCode Rune

Keep the toolkit in the connected server's `opencode.json(c)`. Then, on the computer running Rune, install the native companion with:

```sh
npx opencode-codex-toolkit@latest install-rune
```

The installer uses Node.js and puts the companion in `<Rune data>/plugins/opencode-codex-toolkit/`. For a Rune build or profile with a different data directory, append `--data-dir "/path/to/Rune data"`. The same command updates an existing Codex Usage install and leaves an identical install in place. After an update, fully quit and reopen Rune to load it.

To build and install or update from a source checkout, run `npm ci` if dependencies aren't installed, then run `npm run update:rune` from the checkout. For a different Rune data directory, use `npm run update:rune -- --data-dir "/path/to/Rune data"`.

For manual installation, copy the contents of `rune/` into that same destination, with `plugin.toml` and `init.js` directly inside it. If you’re using a source checkout, run `npm ci` and `npm run build:rune` first.

| OS | Default Rune data directory |
| --- | --- |
| Linux | `${XDG_DATA_HOME:-$HOME/.local/share}/rune-opencode` |
| macOS | `~/Library/Application Support/rune-opencode` |
| Windows | `%APPDATA%\rune-opencode` |

Launch Rune and approve **Codex Usage** when prompted. In a session, click the badge or run `/codex` to open the popover. [Sign-in changes](#manage-saved-accounts) apply to the connected server. File transfers also require Node.js on Rune’s PATH; the Linux save picker requires Zenity.

Use a Rune build with plugin contract **1.15 or newer** (for example, [dev-557](https://github.com/anomalyco/opencode-rune/releases/tag/v0.0.0-dev-557)). For a one-launch development test, build the companion as above, then pass `--plugin-dir /absolute/path/to/opencode-codex-toolkit/rune` to the Rune executable. This skips the trust prompt, so only point it at trusted code.

## Features

| Feature | Where to use it | What it does |
| --- | --- | --- |
| [Terminal usage picker](#terminal-codex-usage) | `/codex` or command palette → **Codex Usage** | Search saved accounts, inspect quota bars, and manage accounts by keyboard. |
| [Quota badge and account switching](#read-quota-and-switch-accounts) | Desktop session header | Shows the active sign-in, short and weekly quota windows when available, reset times, and reset-credit availability. Select another saved browser sign-in for the server. |
| [Browser sign-in and migration](#add-or-migrate-an-account) | **Codex Usage → ⋯ → Add account** or **Reconnect** | Adds a native OpenCode browser credential, supports a manual redirect for remote sign-in, and automatically replaces the selected sign-in only on a verified match. |
| [Account management](#manage-saved-accounts) | An account’s **⋯** menu or TUI details | Renames a saved sign-in or removes it from the connected server after confirmation. |
| [Manual quota reset](#redeem-a-reset-credit) | **Use a reset credit** | Redeems one available reset credit for the selected account after confirmation. |
| [Account export and import](#move-a-saved-sign-in) | **Export account** in account actions, or **⋯ → Export all** / **Import accounts** in Codex Usage | Transfers saved ChatGPT sign-ins as native OpenCode JSON. |
| [Automatic account rotation](#when-an-account-hits-a-cap) | OpenCode server | Retries supported Codex chat requests with another eligible account if a recognized subscription cap is returned before output begins. |
| [Synchronized 5-hour warming](#synchronized-5-hour-warming) | OpenCode server | Sends a minimal background request for each ready Codex browser sign-in on the first primary OpenAI message of each 5-hour cycle so all accounts reset together. |
| [Image generation and editing](#generate-or-edit-an-image) | `generate_image` session tool | Generates or edits one image and returns the saved PNG path directly. |

Rotation and `generate_image` run on the connected OpenCode server, where the server plugin and saved credentials must be available.

## Manage saved accounts

| Where | Actions for all accounts | Actions for one account |
| --- | --- | --- |
| Rune and Electron Desktop | Open **Codex Usage**, then click **⋯** beside the title. | Click **⋯** beside the account name. |
| Terminal (TUI) | Open **`/codex`**, then choose **⋯ Actions** or press **Ctrl+G**. | Highlight an account and press **Enter** to open its details and actions. |

The header menu has **Add account**, **Import accounts**, and **Export all**. An account’s actions include **Rename** and **Remove**, with **Switch to this account**, **Export account**, or **Reconnect** where applicable. **Rename** changes the saved label. **Remove** asks for confirmation before deleting the saved sign-in from the connected OpenCode server.

## Terminal Codex Usage

The prompt footer shows `Codex · Work · 5h 72%` for the active account. If the 5h reading is unavailable, it shows the weekly reading instead (for example, `Codex · Work · Weekly 84%`). If neither is known, it shows only `Codex · Work`. Open `/codex`, type to filter, and use **↑/↓** and **Enter** to inspect an account without switching. **Esc** returns to the picker, then to the prompt.

Details show 5h and weekly **remaining** bars, local reset times, last check, credits, and expiry when reported. An unknown 5h reading appears as `5h: n/a`. **PgUp/PgDn** scroll details in short terminals. Select a command with **↑/↓** and **Enter**: switch, export, reconnect, rename, remove, verify and replace an older sign-in, or redeem a credit, as applicable. Manual removal, manual replacement, and redemption require confirmation.

In the picker, click **⋯ Actions** or press **Ctrl+G** for **Add account**, **Import accounts**, and **Export all**. For remote browser sign-in, paste the full redirect URL. If a paste is rejected while authorization is pending, correct it in the same attempt.

**Import:** Browse folders on the machine running the TUI, press **Enter** on one `.json` backup, then choose **Import** to confirm the filename. A backup can contain multiple accounts. Type to filter, use `../` to go up, or press **Esc** to cancel.

**Export:** Choose **Export account** in the account details, or choose **Export all** and uncheck any accounts you want to leave out. Browse to the destination folder and choose **Save here**. Press **Enter** to accept the suggested filename or enter a different one. If the file already exists, choose another name.

## Add or migrate an account

1. Open **Codex Usage → ⋯ → Add account** and finish signing in through the browser. If the browser cannot reach the machine running OpenCode, expand **Signing in from another device?** in the **Connect › OpenAI** dialog and submit the full redirect URL there.
2. After **Account added** appears, check the email, plan, and usage in the popover. Closing the dialog cancels a pending attempt without removing saved sign-ins.

Chat, quota, reset credits, and images use the same OpenCode credential. An existing Codex browser sign-in needs no second login or linked profile. Older token-sharing and device-code credentials show **Reconnect** and are excluded from automatic rotation.

Keep the server plugin and Rune companion on matching versions. Choose **Reconnect** and sign in to the intended workspace. If the verified email and workspace ID match the selected sign-in, the new credential replaces it and keeps its name. The toolkit remembers the last verified email and workspace ID so it can match expired sign-ins. If either differs or the match cannot be verified, the new account is saved separately. **Add account** updates a single verified match and preserves its saved name. Different workspaces stay separate. Existing duplicates are not merged automatically.

## Token usage sidebar

In Rune or Electron, open **Codex Usage → ↗**. The donut shows each account's share of the selected month's reported tokens. Stacked bars show daily totals; the account rows use a common scale. Hover a bar to compare the same day across accounts. Use the month arrows to browse available history.

The model dropdown under **Est. monthly cost** applies one pricing scenario to the whole month, every account and the peak day. Each desktop app remembers its selection. Changing it recalculates locally and does not switch the chat model. Hover over a daily bar for that day's estimate.

These are USD estimates, not subscription charges. Codex reports total tokens, so the calculation assumes **80% cached input, 15% uncached input and 5% output** for every account. It uses [OpenAI short-context API prices](https://developers.openai.com/api/docs/pricing/) checked December 15, 2026, without extras such as tools or cache writes. For example, GPT-6.3 Astra uses $3.52 per million tokens under that assumption. A missing report shows a dash instead of a zero cost.

The sidebar reads Codex profile history at most once per saved browser sign-in per server calendar day, on demand. The server stores daily counts across restarts, merges corrections, and retains previous data if a refresh fails. OpenAI can report usage several days late. Gray marks indicate missing reports, not zero usage. Totals include only reported values and the daily average divides by the number of dates with at least one report. Removing an account clears its cached history.

## Read quota and switch accounts

The Desktop badge shows the active sign-in and its shortest window with a known remaining percentage. During an OpenAI run the Desktop badge and terminal footer refresh **only the active account** when its cached reading expires, even with account details closed. They check once more on completion, failure, or interruption and stop polling when idle. Opening the popover or `/codex` fetches all accounts and credit details.

Each sign-in reuses its reading for **60 seconds** below 75% used (or when usage is unknown), **30 seconds** at 75% used, **15 seconds** at 90%, and **5 seconds** at 99% or above. The most-used primary or secondary window sets the interval. Clients use the remaining cache lifetime, so starting a run does not restart the countdown. Concurrent refreshes share one request per sign-in. An unavailable window is not the same as a window at 0%.

Choose **⋯ → Switch to this account** on a ready, inactive browser sign-in. This changes the active OpenAI credential across sessions on that server, not just in the current session.

## Redeem a reset credit

When a verified account has an available credit, choose **Use a reset credit** and confirm the account. The plugin refreshes the reading after the attempt. If the outcome is unclear, check the refreshed limits before trying again. Automatic rotation never redeems credits.

For accounts with credits, the open popover shows **Next credit expires** in local time when OpenAI reports an expiry. Expiry dates (including credits with no expiry) are saved by credit ID for that sign-in and workspace, across restarts. Only an open popover fetches missing details. A change in the available count, a redemption attempt, or the earliest expiry passing invalidates the saved list. A replacement that leaves the count unchanged is not detectable from a quota reading alone.

## Move a saved sign-in

**Export a backup.** Choose **⋯ → Export all** in Codex Usage. Every exportable account starts checked. Uncheck any you want to leave out, then export the selection to one native OpenCode JSON file. To back up just one ready account, you can also choose **Export account** in its actions.

**Import a backup.** On the destination, choose **⋯ → Import accounts** and select one or more JSON files. Each file can contain one or more sign-ins. The toolkit rejects invalid entries and repeated credential IDs within the selected files. For browser sign-ins, the server matches the verified email and workspace, even when the backup uses a different credential ID. A newer sign-in replaces a unique match and keeps its saved name. For working accounts, the later access-token expiry wins; equal or older backups are skipped. A conflicting credential ID alone never replaces an account. A batch preserves the destination’s active account if it has one; a single imported browser sign-in becomes active for chat. If a batch stops partway through, the result says how many accounts were saved.

To import older sign-ins for reconnection, select a ChatGPT sign-in on the destination first or include a browser sign-in in the batch. You can also use native `opencode auth import <file>`. For an encrypted `.codex-account` backup from an older release, export again from the source as JSON.

Account transfer requires an HTTPS or loopback connection to the OpenCode server. **The JSON is not encrypted and contains live access and refresh tokens.** Keep it private and out of repositories, logs, and chats. Refreshing the same copied sign-in on two servers can invalidate it.

## When an account hits a cap

On the Codex Responses endpoint, the plugin checks HTTP errors, the start of streamed responses, and early WebSocket frames for recognized subscription usage caps. It activates another eligible browser sign-in and lets OpenCode rebuild the request with the new workspace headers. It does not replay once output or tool work begins. A generic HTTP 429 without a recognized Codex cap does not trigger a switch.

Rotation skips accounts with a known exhausted window and cools down a capped account until the reported reset (or five minutes if no reset was supplied). It prefers accounts with at least 10% remaining in every window whose percentage is known, favoring the earliest reset of their most depleted window. Accounts with no known percentages rank ahead of those with known low headroom. If there is no eligible account, the error includes the earliest reported reset when one is known.

If you switch accounts while a request is in flight, a late cap still puts the original account on cooldown. The plugin leaves your newer selection in place and passes through the original cap instead of requesting a retry.

## Synchronized 5-hour warming

Codex’s 5-hour rate-limit window only begins counting down once an account sends a model request. To keep backup accounts from starting their timers hours later when rotation happens, the server plugin warms all ready `chatgpt-browser` sign-ins together in parallel on the first primary OpenAI request of each 5-hour cycle.

Each non-active eligible account receives a minimal, stateless background request (`store: false`, `stream: true`) directly against the Codex Responses endpoint without blocking your message, changing the active OpenAI credential, or recording cooldowns if an account is capped. After warming, the plugin reads the reported 5-hour `primary_window` reset timestamps and aligns the shared `warm-cycle` timer to the latest 5-hour reset in the batch (falling back to 5 hours from the run, or 5 minutes if every attempt fails transiently). While that 5-hour cycle is active, rotating or sending further messages triggers no extra warming until the synchronized reset time passes.

## Generate or edit an image

With a Codex browser sign-in active, ask in a session:

> Generate a watercolor image of a lighthouse at dusk and save it to `art/lighthouse.png`.

For an edit, ask for the changes and provide a reference path or URL. The toolkit exposes `generate_image` directly to the agent. It uses only the active Codex browser (legacy) sign-in, regardless of the chat provider. If no compatible sign-in is active, it returns an error without sending an image request. It never falls back to OpenCode’s billed image route. If OpenCode exposes `experimental_image_generate` in the plugin tool registry, the toolkit routes that name through the same handler. The tool stays open until it returns **Saved image:** with the final path or reports an error. Stopping the session cancels the in-progress request.

| Input | Behavior |
| --- | --- |
| `prompt` | Required. Describe the image or the edit to make. |
| `images` | Optional. Supply 1–8 reference images as server-local paths or HTTP(S) URLs. Relative paths resolve from the session directory. PNG, JPEG, WebP, and GIF are supported, up to 20 MiB each. |
| `path` | Optional. Relative paths resolve from the session directory; absolute paths are also accepted. The tool requests PNG and authorizes the final `.png` filename before generation (`cover.jpg` becomes `cover.png`). On success it replaces that file. An unexpected output format is not saved. |
| `model` | Omit. The plugin uses `gpt-image-2` with the active browser credential and does not accept a model override. |

Without `path`, the output is saved under `~/.local/share/opencode/disk-tmp/opencode/images/<session-id>/<job-id>/` on the server. OpenCode permissions apply to generation, reference reads or downloads, and explicit output paths. Before requesting an image, the job verifies included Codex usage and refuses to generate when it cannot rule out spending paid usage credits. It does not switch accounts or redeem a reset credit for images. Only call the tool when the user asks to generate or edit an image.

## Troubleshooting

| Symptom | What to check |
| --- | --- |
| No badge or `/codex` command | Check the package on the connected server. For Rune, also check that the native companion is installed and enabled in **Settings → Extensions → Plugins**. |
| **No saved ChatGPT accounts** | In Rune and Electron Desktop, choose **Add account** or **Import accounts** directly in Codex Usage. In the TUI, open **⋯ Actions**. |
| **Codex limits unavailable** | Confirm the connected OpenCode server loads the plugin. If only one account fails verification, retry or reconnect that account. |
| Browser callback cannot reach the server | In the sign-in dialog, expand **Signing in from another device?** and submit the redirect URL before the sign-in expires. |
| Account shows **Reconnect** | Sign in with Codex browser (legacy). Other methods cannot supply all plugin features. A compatible sign-in can also show this action if usage verification fails. |
| Server did not rotate | Check that the request hit a recognized Codex cap before any output and another eligible browser sign-in is saved on the same server. |
| Account transfer fails | Check for HTTPS or loopback. Use native OpenCode JSON backups and check for repeated credential IDs across the selected files. |
| Image generation unavailable | Check the active account’s included quota, credit settings and image entitlement. |

## npm package contents

| Package export | File | Host |
| --- | --- | --- |
| `.` | `dist/index.js` (ESM) | OpenCode server: quota RPC, account rotation, synchronized 5-hour warming, image tool, and legacy profile cleanup. |
| `./gui-experimental` | `dist/gui-experimental.cjs` (CommonJS) | OpenCode Desktop (Electron): session header, account controls, and native import/export dialogs. |
| `./tui` | `dist/tui.js` (ESM) | OpenCode terminal: prompt footer, `/codex` picker, and keyboard account actions. |

The toolkit runs inside OpenCode. Its only standalone command installs the Rune companion. The npm tarball includes the OpenCode bundles, the Rune companion and installer, and this README. For local builds, tests, and release checks, see the [developer README](https://github.com/lubshad/opencode-codex-toolkit/blob/main/docs/development/README.md).
