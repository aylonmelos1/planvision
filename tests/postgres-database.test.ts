import { describe, expect, it } from "vitest";
import { databaseNameFromConnectionString, quoteIdentifier } from "../src/infrastructure/persistence/postgres-database";

describe("bootstrap do PostgreSQL", () => {
  it("lê nomes de banco com caracteres codificados sem expor a URL", () => {
    expect(databaseNameFromConnectionString("postgresql://user:p%40ss@example.test:5432/plano%20ppci")).toBe("plano ppci");
  });

  it("escapa identificadores antes de montar CREATE DATABASE", () => {
    expect(quoteIdentifier('plano"ppci')).toBe('"plano""ppci"');
  });

  it("recusa URL sem nome de banco", () => {
    expect(() => databaseNameFromConnectionString("postgresql://user:pass@example.test")).toThrow("precisa informar");
  });
});
