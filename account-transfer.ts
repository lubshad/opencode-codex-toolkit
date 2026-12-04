import { createCipheriv, createDecipheriv, randomBytes, scrypt } from "node:crypto"
import { promisify } from "node:util"
import { passphraseHint, validPassphrase } from "./transfer-passphrase"

const magic = "CodexToolkit.1."
export const transferLimit = 192 * 1024
const derive = promisify(scrypt) as (password: string, salt: Buffer, length: number, options: { N: number; maxmem: number }) => Promise<Buffer>

const object = (value: unknown): value is Record<string, unknown> => !!value && typeof value === "object" && !Array.isArray(value)
const text = (value: unknown): value is string => typeof value === "string" && value.length > 0
const chatGPTMethod = (value: unknown) =>
  value === "chatgpt-token-sharing" || value === "chatgpt-browser" || value === "chatgpt-headless"

export function transferCredential(value: unknown) {
  if (!object(value) || value.type !== "oauth" || !chatGPTMethod(value.methodID) ||
    !text(value.access) || !text(value.refresh) || typeof value.expires !== "number" ||
    !Number.isSafeInteger(value.expires) || value.expires < 0) throw new Error("Unsupported OpenCode sign-in.")
  return {
    type: "oauth" as const, methodID: value.methodID,
    access: value.access, refresh: value.refresh, expires: value.expires,
    ...(object(value.metadata) ? { metadata: value.metadata } : {}),
  }
}

export function transferCodexAuth(value: unknown) {
  if (!object(value) || (value.auth_mode != null && value.auth_mode !== "chatgpt") ||
    !object(value.tokens) || !text(value.tokens.id_token) || !text(value.tokens.access_token) ||
    !text(value.tokens.refresh_token)) throw new Error("Unsupported Codex sign-in.")
  return {
    auth_mode: "chatgpt", OPENAI_API_KEY: null,
    tokens: {
      id_token: value.tokens.id_token, access_token: value.tokens.access_token, refresh_token: value.tokens.refresh_token,
      ...(text(value.tokens.account_id) ? { account_id: value.tokens.account_id } : {}),
    },
    ...(typeof value.last_refresh === "string" ? { last_refresh: value.last_refresh } : {}),
  }
}

function transferAccount(value: unknown) {
  if (!object(value) || !text(value.label) || value.label.length > 256 || !text(value.identity) ||
    !text(value.sourceID)) throw new Error("Invalid account backup.")
  return {
    label: value.label, identity: value.identity, sourceID: value.sourceID,
    credential: transferCredential(value.credential), codex: transferCodexAuth(value.codex),
  }
}

async function keyFor(passphrase: string, salt: Buffer) {
  if (!validPassphrase(passphrase)) throw new Error(passphraseHint)
  return derive(passphrase, salt, 32, { N: 32_768, maxmem: 64 * 1024 * 1024 })
}

export async function encryptTransfer(value: unknown, passphrase: string) {
  const data = JSON.stringify(transferAccount(value))
  if (Buffer.byteLength(data) > 128 * 1024) throw new Error("Account backup is too large.")
  const salt = randomBytes(16)
  const iv = randomBytes(12)
  const key = await keyFor(passphrase, salt)
  try {
    const cipher = createCipheriv("aes-256-gcm", key, iv)
    cipher.setAAD(Buffer.from(magic))
    const ciphertext = Buffer.concat([cipher.update(data, "utf8"), cipher.final()])
    return magic + Buffer.concat([salt, iv, cipher.getAuthTag(), ciphertext]).toString("base64url")
  } finally {
    key.fill(0)
  }
}

export async function decryptTransfer(bundle: string, passphrase: string) {
  if (bundle.length > transferLimit || !bundle.startsWith(magic)) throw new Error("Invalid account backup.")
  const encoded = bundle.slice(magic.length)
  if (!/^[A-Za-z0-9_-]+$/.test(encoded)) throw new Error("Invalid account backup.")
  const data = Buffer.from(encoded, "base64url")
  if (data.length <= 44 || data.toString("base64url") !== encoded) throw new Error("Invalid account backup.")
  const key = await keyFor(passphrase, data.subarray(0, 16))
  try {
    const decipher = createDecipheriv("aes-256-gcm", key, data.subarray(16, 28))
    decipher.setAAD(Buffer.from(magic))
    decipher.setAuthTag(data.subarray(28, 44))
    return transferAccount(JSON.parse(Buffer.concat([decipher.update(data.subarray(44)), decipher.final()]).toString("utf8")))
  } finally {
    key.fill(0)
  }
}
