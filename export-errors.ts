export const exportErrors = {
  credential: "OpenCode could not export this ChatGPT sign-in. Reconnect the account in OpenCode and try again.",
} as const

export type ExportError = keyof typeof exportErrors
