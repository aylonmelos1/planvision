import { readFile } from "node:fs/promises";
import path from "node:path";
import { describe, expect, it } from "vitest";

describe("contrato da recuperação administrativa", () => {
  it("permite registrar a recuperação local sem gravar uma credencial", async () => {
    const migration = await readFile(path.resolve(process.cwd(), "migrations/012_superadmin_recovery.sql"), "utf8");
    expect(migration).toContain("'superadmin_recovered'");
    expect(migration).not.toMatch(/password_hash|password\s*=/i);
  });
});
