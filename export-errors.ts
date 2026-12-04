export const exportErrors = {
  busy: "Another operation is in progress for this account. Try exporting again shortly.",
  credential: "OpenCode could not export this ChatGPT sign-in. Reconnect the account in OpenCode and try again.",
  profile: "Open Codex Usage and reconnect the browser account before exporting.",
  backup: "OpenCode could not encrypt this account backup.",
} as const

export type ExportError = keyof typeof exportErrors
