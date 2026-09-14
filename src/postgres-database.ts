import { Pool } from "pg";

/**
 * Extracts the database name without ever logging the connection string.
 * URL is used instead of string splitting so encoded passwords and hosts keep
 * working with normal PostgreSQL connection URLs.
 */
export function databaseNameFromConnectionString(connectionString: string): string {
  let parsed: URL;
  try {
    parsed = new URL(connectionString);
  } catch {
    throw new Error("DATABASE_URL não é uma URL PostgreSQL válida");
  }
  const databaseName = decodeURIComponent(parsed.pathname.replace(/^\/+/, "")).trim();
  if (!databaseName) throw new Error("DATABASE_URL precisa informar o nome do banco");
  return databaseName;
}

export function quoteIdentifier(identifier: string): string {
  if (!identifier || identifier.includes("\0")) throw new Error("Nome de banco inválido");
  return `"${identifier.replace(/"/g, '""')}"`;
}

function safeDatabaseError(error: unknown): string {
  const record = error && typeof error === "object" ? error as Record<string, unknown> : {};
  const code = typeof record.code === "string" ? record.code : undefined;
  if (code === "28P01") return "usuário ou senha do PostgreSQL rejeitados";
  if (code === "3D000") return "o banco administrativo informado não existe";
  if (code === "42501") return "o usuário não tem permissão para criar bancos (CREATEDB)";
  if (code === "ECONNREFUSED") return "o servidor PostgreSQL recusou a conexão";
  if (code === "ENOTFOUND") return "o endereço do PostgreSQL não foi encontrado";
  return "a conexão administrativa do PostgreSQL falhou";
}

/**
 * Creates DATABASE_URL's target database when it is missing.
 * PostgreSQL cannot parameterize an identifier, so the only interpolated
 * value is quoted as an identifier and never treated as SQL code.
 */
export async function ensurePostgresDatabase(connectionString: string, adminDatabase = "postgres"): Promise<void> {
  const targetDatabase = databaseNameFromConnectionString(connectionString);
  const normalizedAdmin = adminDatabase.trim();
  if (!normalizedAdmin) throw new Error("POSTGRES_ADMIN_DATABASE não pode ser vazio");

  let targetUrl: URL;
  try {
    targetUrl = new URL(connectionString);
  } catch {
    throw new Error("DATABASE_URL não é uma URL PostgreSQL válida");
  }
  targetUrl.pathname = `/${encodeURIComponent(normalizedAdmin)}`;

  const adminPool = new Pool({ connectionString: targetUrl.toString(), max: 1 });
  try {
    let exists: boolean;
    try {
      const result = await adminPool.query("SELECT 1 FROM pg_database WHERE datname=$1", [targetDatabase]);
      exists = (result.rowCount ?? 0) > 0;
    } catch (error) {
      throw new Error(`Não foi possível verificar o banco administrativo do PostgreSQL: ${safeDatabaseError(error)}`);
    }
    if (exists) return;

    try {
      await adminPool.query(`CREATE DATABASE ${quoteIdentifier(targetDatabase)}`);
    } catch (error) {
      const code = error && typeof error === "object" ? (error as Record<string, unknown>).code : undefined;
      // Another process may have created it between SELECT and CREATE.
      if (code !== "42P04") {
        throw new Error(`Não foi possível criar o banco "${targetDatabase}": ${safeDatabaseError(error)}`);
      }
    }
  } finally {
    await adminPool.end();
  }
}
