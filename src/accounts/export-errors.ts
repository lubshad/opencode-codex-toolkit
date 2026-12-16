export const exportErrors = {
  credential: "OpenCode could not export this ChatGPT sign-in. Reconnect the account in OpenCode and try again.",
  size: "The selected accounts exceed the backup size limit. Select fewer accounts and try again.",
  unavailable: "Could not export the selected accounts.",
  destination: "Could not save the backup. Choose a new file in a writable folder.",
  transport: "Account transfer requires HTTPS or a local connection.",
} as const

export type ExportError = keyof typeof exportErrors

export class AccountExportError extends Error {
  constructor(readonly reason: ExportError) {
    super(exportErrors[reason])
  }
}

export function accountExportError(value: unknown) {
  const error = value as { type?: unknown; data?: { reason?: unknown } } | null
  const reason = error?.data?.reason
  return new AccountExportError(error?.type === "export_failed" && (reason === "credential" || reason === "size")
    ? reason : "unavailable")
}

export const inactiveImportRequired = "Select a ChatGPT sign-in first so OpenCode can keep the imported older sign-in inactive."
