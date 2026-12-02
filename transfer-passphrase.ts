export const passphraseSchema = { type: "string", minLength: 6, maxLength: 256 } as const
export const passphraseHint = `Use a passphrase of ${passphraseSchema.minLength} to ${passphraseSchema.maxLength} characters.`
export function validPassphrase(value: string) {
  const length = Array.from(value).length
  return length >= passphraseSchema.minLength && length <= passphraseSchema.maxLength
}
