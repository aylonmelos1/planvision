import { readFile } from "node:fs/promises";
import path from "node:path";
import { describe, expect, it } from "vitest";

describe("migração de autenticação por e-mail", () => {
  it("preserva contas antigas sem e-mail e adiciona estado de aprovação, OTP e rate limit persistente", async () => {
    const migration = await readFile(path.resolve(process.cwd(), "migrations/013_email_authentication.sql"), "utf8");
    expect(migration).toMatch(/ADD COLUMN IF NOT EXISTS email TEXT/i);
    expect(migration).toMatch(/email_verified_at TIMESTAMPTZ/i);
    expect(migration).toMatch(/registration_status TEXT NOT NULL DEFAULT 'approved'/i);
    expect(migration).toMatch(/CREATE UNIQUE INDEX IF NOT EXISTS access_users_email_normalized_uq/i);
    expect(migration).toMatch(/CREATE TABLE IF NOT EXISTS auth_challenges/i);
    expect(migration).toMatch(/code_hash CHAR\(64\)/i);
    expect(migration).toMatch(/attempt_count INTEGER NOT NULL DEFAULT 0/i);
    expect(migration).toMatch(/CREATE TABLE IF NOT EXISTS auth_rate_limits/i);
    expect(migration).not.toMatch(/UPDATE access_users SET email\s*=/i);
  });
});
