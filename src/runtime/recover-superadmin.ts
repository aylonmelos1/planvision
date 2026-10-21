import { createInterface } from "node:readline";
import { StringDecoder } from "node:string_decoder";
import { Pool } from "pg";
import { AccessControlService } from "../application/access-control";
import { assertProductionRequirements, config } from "../config/index";
import { PostgresAccessControlRepository } from "../infrastructure/persistence/postgres-access-control";

function promptUsername(): Promise<string> {
  const readline = createInterface({ input: process.stdin, output: process.stdout });
  return new Promise((resolve, reject) => {
    readline.question("Usuário da conta superadministradora existente: ", (answer) => {
      readline.close();
      resolve(answer.trim());
    });
    readline.on("error", (error) => {
      readline.close();
      reject(error);
    });
  });
}

function promptHidden(label: string): Promise<string> {
  const input = process.stdin;
  if (!input.isTTY || typeof input.setRawMode !== "function") {
    return Promise.reject(new Error("Execute a recuperação em um terminal interativo para ocultar a senha digitada."));
  }
  const previousRawMode = Boolean(input.isRaw);
  const decoder = new StringDecoder("utf8");
  let value = "";
  let settled = false;
  process.stdout.write(label);

  return new Promise((resolve, reject) => {
    const cleanup = (): void => {
      input.off("data", onData);
      input.setRawMode(previousRawMode);
      input.pause();
      process.stdout.write("\n");
    };
    const finish = (error?: Error): void => {
      if (settled) return;
      settled = true;
      cleanup();
      if (error) reject(error);
      else resolve(value);
    };
    const onData = (chunk: Buffer | string): void => {
      const decoded = decoder.write(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
      for (const character of decoded) {
        if (character === "\u0003" || character === "\u0004") {
          finish(new Error("Operação cancelada."));
          return;
        }
        if (character === "\r" || character === "\n") {
          finish();
          return;
        }
        if (character === "\u007f" || character === "\b") {
          value = Array.from(value).slice(0, -1).join("");
        } else if (character >= " ") {
          value += character;
        }
      }
    };
    input.setRawMode(true);
    input.resume();
    input.on("data", onData);
  });
}

async function main(): Promise<void> {
  assertProductionRequirements("recover-superadmin", config);
  if (!process.argv.includes("--confirm-superadmin-recovery")) {
    throw new Error("Confirme a operação usando: npm run admin:recover -- --confirm-superadmin-recovery");
  }
  if (!config.databaseUrl) throw new Error("DATABASE_URL precisa estar configurada para recuperar uma conta existente.");

  const username = await promptUsername();
  const password = await promptHidden("Nova senha (12 a 200 caracteres; entrada oculta): ");
  const confirmation = await promptHidden("Confirme a nova senha: ");
  if (password !== confirmation) throw new Error("As senhas não conferem. Nenhuma alteração foi feita.");

  const pool = new Pool({ connectionString: config.databaseUrl, max: 1 });
  try {
    const repository = new PostgresAccessControlRepository(pool);
    const accessControl = new AccessControlService(repository);
    await accessControl.recoverSuperadminPassword(username, password);
    process.stdout.write("Senha da conta superadministradora atualizada; sessões anteriores revogadas e evento de auditoria registrado.\n");
  } finally {
    await pool.end();
  }
}

main().catch((error: unknown) => {
  const record = error && typeof error === "object" ? error as Record<string, unknown> : {};
  const code = typeof record.code === "string" ? ` (${record.code})` : "";
  const message = error instanceof Error ? error.message : "falha desconhecida";
  process.stderr.write(`Recuperação não concluída${code}: ${message}\n`);
  process.exitCode = 1;
});
