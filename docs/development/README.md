# OpenCode Codex Toolkit developer README

Build and test the OpenCode V2 plugin from this repository. The [root README](../../README.md) is also shipped to npm; it is the source of truth for installation, supported features, and user workflows.

## Build and test

Install Node.js, npm, and Bun. The [release action](../../.github/actions/package/action.yml) pins the CI versions (Node.js 24 and Bun 1.4.5).

```sh
npm ci
npm run build:desktop
bun --conditions=browser test
npm pack --dry-run
```

- `--conditions=browser` selects Solid's reactive browser build, which the sign-in polling test needs.
- `npm run build:desktop` generates `rune/workflows.js`, which the desktop tests load. Rebuild it after changing the workflow source.
- `npm pack --dry-run` runs `prepack` to build the package. Confirm the list includes `rune/workflows.js`, the desktop manifest, entrypoint, and both `rune/quota-*.js` modules.
- For iterative builds without packing, use `npm run build` or run `build:server`, `build:tui`, and `build:desktop` individually as needed.

## Try a local build in OpenCode

Run `npm run build` (or `npm run update:all`) to rebuild the server, TUI, and native desktop UI. For desktop-only changes, `npm run update:desktop` runs `build:desktop`. Both update commands build in the checkout. If you previously installed a manual copy, move it outside the desktop plugins directory and reopen OpenCode Dev so it can discover the package.

After `npm run build`, replace the npm entry in your global OpenCode config's `plugins` array with the **absolute path to the checkout directory**, not an individual source or bundle file:

```json
{
  "$schema": "https://opencode.ai/config.json",
  "plugins": ["/absolute/path/to/opencode-codex-toolkit"]
}
```

The directory's `package.json` resolves all three parts. Open a session in OpenCode Dev or run `/codex` in the TUI and verify **Codex Usage** appears. When testing account changes, use sign-ins you control on a test server: switching changes the active account on the whole server, importing can change that selection, and reset redemption consumes a real credit. Use the unit tests for cap handling and reset-related checks rather than exhausting real quota or redeeming a real credit.

In OpenCode Dev, check that `/api/plugin` advertises `features.gui` for the toolkit and `/api/plugin/gui?id=opencode-codex-toolkit` points to `rune/plugin.toml` on the local server. Verify the package trust prompt, badge and sidebar. The following preview bypasses capability checks and package discovery. For UI iteration, launch the app with `--plugin-dir "$PWD/rune"` and open a session. Verify both the badge and `/codex` open the native popover below the badge. To verify registration without a live account, use OpenCode Dev's built-in session scene:

```sh
opencode-dev --scene session --snap /path/to/scene.png --tree /path/to/tree.json --plugin-dir "$PWD/rune"
```

The tree should contain a **Show Codex usage** button. See the [Rune API research note](rune-plugin-research.md) for the upstream contract, installation paths, and scope.

## Source map

| Change or investigate | Start here |
| --- | --- |
| Terminal footer, picker and account actions | [`src/tui/index.tsx`](../../src/tui/index.tsx), [`src/tui/display.ts`](../../src/tui/display.ts), and [`src/tui/actions.ts`](../../src/tui/actions.ts). Run `/codex` in the full-screen TUI to try the local build. |
| Server registration and shutdown | [`src/index.ts`](../../src/index.ts) wires quota, rotation, warming, image jobs, and legacy state cleanup together. |
| Quota interpretation and refresh | [`rune/quota-display.js`](../../rune/quota-display.js) selects windows and interprets readings; [`rune/quota-refresh.js`](../../rune/quota-refresh.js) decides which replies to apply and when to poll. Both clients use these modules. |
| Quota monitoring | [`src/quota/monitor.ts`](../../src/quota/monitor.ts) handles primary model requests. [`src/quota/readings.ts`](../../src/quota/readings.ts) owns per-workspace deadlines, pending reads and retry timing. [`src/quota/status.ts`](../../src/quota/status.ts) emits an empty update event; both displays request cached readings on receipt. |
| Server account readings | [`src/accounts/readings.ts`](../../src/accounts/readings.ts) coordinates usage, credit expiry, and cooldown across status, rotation, redemption, and cleanup. |
| Desktop badge, native popover, and quota RPC | [`rune/init.js`](../../rune/init.js) registers the desktop UI, scopes requests to the routed server, and handles the popover's refresh and account actions. |
| Browser sign-in and redirect retries | [`src/auth/browser-sign-in.ts`](../../src/auth/browser-sign-in.ts) owns a single OAuth attempt, including polling, redirect retries, cancellation, and completion. Desktop and terminal own their prompts. |
| Verified replacement and reset-credit retries (both displays) | [`src/accounts/operations.ts`](../../src/accounts/operations.ts) rechecks the confirmed identity before changing credentials and retains a redemption key when a reply is lost. Each display owns its prompt and feedback. |
| Quota freshness and browser credential checks | [`src/quota/readings.ts`](../../src/quota/readings.ts) owns pending reads, adaptive refresh delays and rotation snapshots per plugin instance. [`src/quota/status.ts`](../../src/quota/status.ts) resolves credentials and invalidates readings after redemption; [`src/auth/legacy-codex.ts`](../../src/auth/legacy-codex.ts) verifies workspace identity and calls Codex. |
| Desktop/server contract | [`src/quota/rpc.ts`](../../src/quota/rpc.ts) defines `accounts`, `status`, `matchSignIn`, `reconnectPlan`, `switchAccount`, `redeem`, and `exportAccount`. It is internal to the plugin; the package does not export a standalone RPC subpath. |
| Account transfer | [`src/accounts/transfer-client.ts`](../../src/accounts/transfer-client.ts) owns credential import and backup file lifetime. [`rune/accounts.js`](../../rune/accounts.js) handles desktop transfers with the Node.js helper; the terminal requests a new file only. [`src/accounts/transfer.ts`](../../src/accounts/transfer.ts) validates the native JSON format. Keep credential bundles out of renderer state and logs. |
| Subscription-cap retry | [`src/accounts/rotation.ts`](../../src/accounts/rotation.ts) detects early HTTP, stream, and WebSocket caps, ranks available credentials, persists cooldowns, and asks OpenCode to retry. |
| Synchronized 5-hour warming | [`src/accounts/warming.ts`](../../src/accounts/warming.ts) stores the shared schedule in `warm-cycle`. For a missed warm, compare `warm/<credential ID>` (latest result, reason, timestamps) with `quota/<credential ID>` (cooldown and next check). [`src/accounts/readings.ts`](../../src/accounts/readings.ts) reconciles both with verified provider readings. |
| Image jobs and shutdown | [`src/images/generation.ts`](../../src/images/generation.ts) checks permissions and prepares references during the invocation. The tool awaits generation and returns the path after the atomic rename. Both session cancellation and plugin shutdown abort in-flight requests. [`src/images/generation.test.ts`](../../src/images/generation.test.ts) exercises these paths with a simulated image response. |
| Old linked-profile and cooldown cleanup | [`src/accounts/profile-cleanup.ts`](../../src/accounts/profile-cleanup.ts) removes orphaned storage keys at startup and on OpenAI credential updates. Only this server’s `profile/<credential ID>` records identify legacy directories for removal. Unattributed folders in a shared home are retained. |
| Package exports and builds | [`package.json`](../../package.json) defines the three entry points and the publish allowlist. Bun bundles native workflows; [`vite.tui.config.ts`](../../vite.tui.config.ts) compiles terminal JSX against the host's OpenTUI runtime. |

## Release

See [Publishing to npm](../../RELEASING.md) for the branch, version bump, CI, and trusted publishing process. A dry run inspects the package without publishing it. Release CI also checks that the version is not already on npm.
