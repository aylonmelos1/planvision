import { createCipheriv, createDecipheriv, randomBytes } from "node:crypto";
import { PlanvisionError } from "../domain/errors";

export type EncryptedSettingSecret = {
  ciphertext: Uint8Array;
  iv: Uint8Array;
  authTag: Uint8Array;
};

function encryptionKey(value: string | undefined): Buffer {
  const trimmed = value?.trim();
  if (!trimmed) {
    throw new PlanvisionError(
      "SETTINGS_ENCRYPTION_KEY_REQUIRED",
      "Defina SETTINGS_ENCRYPTION_KEY antes de salvar ou usar chaves secretas das configurações administrativas.",
      503
    );
  }
  const decoded = Buffer.from(trimmed, "base64");
  const normalized = trimmed.replace(/=+$/, "");
  if (decoded.length !== 32 || decoded.toString("base64").replace(/=+$/, "") !== normalized) {
    throw new PlanvisionError(
      "SETTINGS_ENCRYPTION_KEY_INVALID",
      "SETTINGS_ENCRYPTION_KEY precisa ser uma chave Base64 válida de 32 bytes. Gere uma com: openssl rand -base64 32",
      503
    );
  }
  return decoded;
}

export function hasValidSettingsEncryptionKey(value: string | undefined): boolean {
  try { encryptionKey(value); return true; } catch { return false; }
}

function additionalData(settingKey: string): Buffer {
  return Buffer.from(`planvision:runtime-setting:v1:${settingKey}`, "utf8");
}

export function encryptSettingSecret(settingKey: string, value: string, keyValue: string | undefined): EncryptedSettingSecret {
  const iv = randomBytes(12);
  const cipher = createCipheriv("aes-256-gcm", encryptionKey(keyValue), iv);
  cipher.setAAD(additionalData(settingKey));
  const ciphertext = Buffer.concat([cipher.update(value, "utf8"), cipher.final()]);
  return { ciphertext, iv, authTag: cipher.getAuthTag() };
}

export function decryptSettingSecret(settingKey: string, encrypted: EncryptedSettingSecret, keyValue: string | undefined): string {
  try {
    const decipher = createDecipheriv("aes-256-gcm", encryptionKey(keyValue), Buffer.from(encrypted.iv));
    decipher.setAAD(additionalData(settingKey));
    decipher.setAuthTag(Buffer.from(encrypted.authTag));
    return Buffer.concat([decipher.update(Buffer.from(encrypted.ciphertext)), decipher.final()]).toString("utf8");
  } catch (error) {
    if (error instanceof PlanvisionError) throw error;
    throw new PlanvisionError(
      "SETTINGS_SECRET_DECRYPTION_FAILED",
      `Não foi possível abrir o segredo salvo para ${settingKey}. Confira SETTINGS_ENCRYPTION_KEY; nenhum valor foi alterado.`,
      503
    );
  }
}
