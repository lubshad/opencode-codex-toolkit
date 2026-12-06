export const exportErrors = {
  credential: "OpenCode could not export this ChatGPT sign-in. Reconnect the account in OpenCode and try again.",
} as const

export type ExportError = keyof typeof exportErrors

export const inactiveImportRequired = "Select a ChatGPT sign-in first so OpenCode can keep the imported older sign-in inactive."
