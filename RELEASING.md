# Publishing to npm

Develop on `develop`. To prepare a release, update the package version and lockfile
with `npm version patch --no-git-tag-version` (choose `minor` or `major` when appropriate).
Commit and push the changes, then open a PR with `gh pr create --base main --head develop`.

The required **Verify npm package** check builds the tarball, checks that each exported
bundle is included, and rejects versions already on npm. Merging the PR triggers
**Publish to npm** on the merged commit. Keep `develop` when merging and sync `main`
back into `develop` before the next release.

Before the first merge, a package maintainer must configure the npm package's
**Trusted Publisher → GitHub Actions**: owner `lubshad`, repo `opencode-codex-toolkit`,
workflow filename `publish.yml`, no environment, with **Allow npm publish** enabled.
No npm token is required. Verify the release with `npm view opencode-codex-toolkit@latest version`.
