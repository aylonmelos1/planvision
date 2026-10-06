import {
  createCipheriv,
  createDecipheriv,
  createHash,
  createHmac,
  randomBytes,
  timingSafeEqual
} from "node:crypto";
import { PlanvisionError } from "../domain/errors";
import { EncryptedTotpSecret } from "../domain/access-control";

export const TOTP_PERIOD_SECONDS = 30;
export const TOTP_DIGITS = 6;
export const TOTP_CLOCK_WINDOW = 1;
export const TOTP_ENROLLMENT_TTL_MS = 10 * 60 * 1_000;
export const TOTP_RECOVERY_CODE_COUNT = 10;

const BASE32_ALPHABET = "ABCDEFGHIJKLMNOPQRSTUVWXYZ234567";

function totpEncryptionKey(value?: string): Buffer {
  const normalized = value?.trim();
  if (!normalized) {
    throw new PlanvisionError("TOTP_ENCRYPTION_NOT_CONFIGURED", "A criptografia de segundo fator não está configurada neste processo", 503);
  }
  const decoded = Buffer.from(normalized, "base64");
  if (decoded.length !== 32 || decoded.toString("base64").replace(/=+$/, "") !== normalized.replace(/=+$/, "")) {
    throw new PlanvisionError("TOTP_ENCRYPTION_NOT_CONFIGURED", "A chave de criptografia de segundo fator precisa ser uma chave Base64 válida de 32 bytes", 503);
  }
  return decoded;
}

function secretAdditionalData(userId: string): Buffer {
  return Buffer.from(`planvision:totp-secret:v1:${userId}`, "utf8");
}

export function encryptTotpSecret(secret: string, keyValue: string | undefined, userId: string): EncryptedTotpSecret {
  const iv = randomBytes(12);
  const cipher = createCipheriv("aes-256-gcm", totpEncryptionKey(keyValue), iv);
  cipher.setAAD(secretAdditionalData(userId));
  const ciphertext = Buffer.concat([cipher.update(secret, "utf8"), cipher.final()]);
  return { ciphertext, iv, authTag: cipher.getAuthTag() };
}

export function decryptTotpSecret(encrypted: EncryptedTotpSecret, keyValue: string | undefined, userId: string): string {
  try {
    const decipher = createDecipheriv("aes-256-gcm", totpEncryptionKey(keyValue), Buffer.from(encrypted.iv));
    decipher.setAAD(secretAdditionalData(userId));
    decipher.setAuthTag(Buffer.from(encrypted.authTag));
    return Buffer.concat([decipher.update(Buffer.from(encrypted.ciphertext)), decipher.final()]).toString("utf8");
  } catch (error) {
    if (error instanceof PlanvisionError) throw error;
    throw new PlanvisionError("TOTP_SECRET_UNAVAILABLE", "Não foi possível abrir o segredo de autenticação em duas etapas", 503);
  }
}

function encodeBase32(bytes: Uint8Array): string {
  let bits = 0;
  let value = 0;
  let result = "";
  for (const byte of bytes) {
    value = (value << 8) | byte;
    bits += 8;
    while (bits >= 5) {
      result += BASE32_ALPHABET[(value >>> (bits - 5)) & 31];
      bits -= 5;
    }
  }
  if (bits > 0) result += BASE32_ALPHABET[(value << (5 - bits)) & 31];
  return result;
}

function decodeBase32(value: string): Buffer {
  let bits = 0;
  let buffer = 0;
  const bytes: number[] = [];
  for (const character of value.toUpperCase().replace(/=+$/, "")) {
    const index = BASE32_ALPHABET.indexOf(character);
    if (index < 0) throw new PlanvisionError("TOTP_SECRET_UNAVAILABLE", "O segredo de autenticação salvo é inválido", 503);
    buffer = (buffer << 5) | index;
    bits += 5;
    if (bits >= 8) {
      bytes.push((buffer >>> (bits - 8)) & 255);
      bits -= 8;
    }
  }
  return Buffer.from(bytes);
}

export function generateTotpSecret(): string {
  return encodeBase32(randomBytes(20));
}

function totpAtStep(secret: string, step: number): string {
  const counter = Buffer.alloc(8);
  counter.writeBigUInt64BE(BigInt(step));
  const digest = createHmac("sha1", decodeBase32(secret)).update(counter).digest();
  const offset = digest[digest.length - 1] & 0x0f;
  const binary = ((digest[offset] & 0x7f) << 24)
    | ((digest[offset + 1] & 0xff) << 16)
    | ((digest[offset + 2] & 0xff) << 8)
    | (digest[offset + 3] & 0xff);
  return (binary % 10 ** TOTP_DIGITS).toString().padStart(TOTP_DIGITS, "0");
}

export function matchingTotpStep(secret: string, code: string, now: Date): number | undefined {
  if (!/^\d{6}$/.test(code)) return undefined;
  const currentStep = Math.floor(now.getTime() / (TOTP_PERIOD_SECONDS * 1_000));
  const submitted = Buffer.from(code, "ascii");
  let matchedStep: number | undefined;
  for (let offset = -TOTP_CLOCK_WINDOW; offset <= TOTP_CLOCK_WINDOW; offset += 1) {
    const step = currentStep + offset;
    if (step < 0) continue;
    const expected = Buffer.from(totpAtStep(secret, step), "ascii");
    if (timingSafeEqual(expected, submitted)) matchedStep = Math.max(matchedStep ?? -1, step);
  }
  return matchedStep;
}

export function totpProvisioningUri(input: { secret: string; issuer: string; account: string }): string {
  const label = `${input.issuer}:${input.account}`;
  const query = new URLSearchParams({
    secret: input.secret,
    issuer: input.issuer,
    algorithm: "SHA1",
    digits: String(TOTP_DIGITS),
    period: String(TOTP_PERIOD_SECONDS)
  });
  return `otpauth://totp/${encodeURIComponent(label)}?${query.toString()}`;
}

export function generateRecoveryCodes(count = TOTP_RECOVERY_CODE_COUNT): string[] {
  return Array.from({ length: count }, () => {
    const raw = encodeBase32(randomBytes(15));
    return raw.match(/.{1,4}/g)?.join("-") || raw;
  });
}

export function recoveryCodeHash(code: string): string | undefined {
  const normalized = code.trim().toUpperCase().replace(/[\s-]/g, "");
  if (!/^[A-Z2-7]{24}$/.test(normalized)) return undefined;
  return createHash("sha256").update(normalized, "ascii").digest("hex");
}
