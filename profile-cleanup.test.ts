import assert from "node:assert/strict"
import { test } from "node:test"
import { mkdir, mkdtemp, readdir, rm } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import type { Plugin } from "@opencode/plugin"
import { profileName, watchProfileRemoval } from "./profile-cleanup"

test("cleanup in a shared home only retires folders linked by this server's profile records", async () => {
  const directory = await mkdtemp(join(tmpdir(), "codex-shared-profiles-"))
  const keys = new Set(["profile/removed", "profile/live", "identity/expired", "quota/other", "warm/removed"])
  const done = Promise.withResolvers<void>()
  try {
    for (const id of ["removed", "live", "other"]) await mkdir(join(directory, profileName(id)))
    const stop = watchProfileRemoval({
      event: { subscribe: async function* () {} },
      integration: { get: () => ({ data: { connections: [{ type: "credential", id: "live" }] } }) },
      storage: {
        scan: ({ prefix }: { prefix: string }) => ({ entries: [...keys].filter(k => k.startsWith(prefix)).map(key => ({ key })) }),
        remove: (key: string) => { keys.delete(key); if (key === "quota/other") done.resolve() },
      },
    } as unknown as Plugin.Context, directory)
    try {
      await done.promise
      assert.deepEqual([...keys], ["profile/live"])
      assert.deepEqual((await readdir(directory)).sort(), [profileName("live"), profileName("other")].sort())
    } finally { stop() }
  } finally { await rm(directory, { force: true, recursive: true }) }
})
