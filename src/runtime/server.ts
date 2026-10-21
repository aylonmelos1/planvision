import "../infrastructure/error-tracking";
import { Pool } from "pg";
import { loadCatalog } from "../infrastructure/catalog";
import { assertProductionRequirements, config, runtimeEnvironment } from "../config/index";
import { MemoryRepository } from "../infrastructure/persistence/memory-repository";
import { PostgresRepository } from "../infrastructure/persistence/postgres-repository";
import { ensurePostgresDatabase } from "../infrastructure/persistence/postgres-database";
import { createDispatcher } from "../infrastructure/queue";
import { createApp } from "../interfaces/http/server";
import { Storage } from "../infrastructure/storage";
import { AnalysisRepository, Catalog } from "../domain/types";
import { createLogger } from "../infrastructure/logger";
import { loadRuntimeConfig } from "../application/settings/runtime-settings";
import { AccessControlService } from "../application/access-control";
import { PostgresAccessControlRepository } from "../infrastructure/persistence/postgres-access-control";
import { assertRuntimeIdentityRequirements, warnOnBroadClientIpProxyTrust } from "./runtime-requirements";
import { EmailAuthenticationService } from "../application/email-authentication";
import { createEmailCodeSender } from "../infrastructure/email-code-sender";
import { retryPendingAnalysisStorageCleanup } from "../application/analysis/analysis-storage-cleanup";
import { listenHttp } from "./listen";
import { startMetricsServer } from "../infrastructure/http-observability";

const emailDeliveryConfigured = (emailAuth: typeof config.emailAuth): boolean =>
  Boolean(emailAuth && createEmailCodeSender(emailAuth).isConfigured());

async function main(): Promise<void> {
  assertProductionRequirements("server", config);
  assertRuntimeIdentityRequirements({
    nodeEnvironment: runtimeEnvironment.nodeEnvironment,
    databaseConfigured: Boolean(config.databaseUrl),
    bootstrapAdminConfigured: Boolean(config.adminPassword),
    bootstrapAdminPasswordLength: config.adminPassword?.length,
    bootstrapAdminEmailConfigured: Boolean(config.adminEmail),
    emailChallengeSecretConfigured: Boolean(config.emailAuth?.challengeSecret && Buffer.byteLength(config.emailAuth.challengeSecret, "utf8") >= 32),
    emailDeliveryConfigured: emailDeliveryConfigured(config.emailAuth),
    effectiveEmailConfigurationResolved: !config.databaseUrl,
    host: config.host,
    singleUserPasswordConfigured: Boolean(config.singleUserPassword)
  });
  const logger = createLogger("planvision");
  warnOnBroadClientIpProxyTrust(config, logger);
  const catalog: Catalog = await loadCatalog(config.catalogPath);
  const storage = new Storage(config.storageRoot);
  await storage.init();

  let repo: AnalysisRepository;
  let databasePool: Pool | undefined;
  let accessControl: AccessControlService | undefined;
  let emailAuthentication: EmailAuthenticationService | undefined;
  let closeRepository = async (): Promise<void> => undefined;
  if (config.databaseUrl) {
    await ensurePostgresDatabase(config.databaseUrl, config.postgresAdminDatabase);
    const pool = new Pool({ connectionString: config.databaseUrl });
    databasePool = pool;
    const postgres = new PostgresRepository(pool, catalog);
    await postgres.initialize();
    repo = postgres;
    const accessRepository = new PostgresAccessControlRepository(pool);
    accessControl = new AccessControlService(accessRepository);
    emailAuthentication = new EmailAuthenticationService(accessRepository, async () => {
      const runtimeConfig = await loadRuntimeConfig(config, postgres, config.settingsEncryptionKey);
      return {
        sender: createEmailCodeSender(runtimeConfig.emailAuth || {}),
        challengeSecret: runtimeConfig.emailAuth?.challengeSecret,
        totpEncryptionKey: runtimeConfig.settingsEncryptionKey
      };
    });
    if (config.adminPassword) {
      await accessControl.bootstrapSuperadmin(config.adminUsername, config.adminPassword, config.adminEmail);
      logger.info("access_control_ready");
    } else {
      logger.warn("access_control_bootstrap_missing", "Defina ADMIN_PASSWORD para criar o primeiro administrador do banco");
    }
    closeRepository = () => postgres.close();
    logger.info("database_ready");
  } else {
    repo = new MemoryRepository(catalog);
    logger.warn("database_disabled", "Usando memória local; os resultados serão perdidos ao reiniciar o servidor");
  }

  const getRuntimeConfig = async () => {
    return loadRuntimeConfig(config, repo, config.settingsEncryptionKey);
  };
  await retryPendingAnalysisStorageCleanup({ repo, storage, logger });
  const activeRuntimeConfig = await getRuntimeConfig();
  assertProductionRequirements("server", config, { effectiveConfig: activeRuntimeConfig });
  assertRuntimeIdentityRequirements({
    nodeEnvironment: runtimeEnvironment.nodeEnvironment,
    databaseConfigured: Boolean(config.databaseUrl),
    bootstrapAdminConfigured: Boolean(config.adminPassword),
    bootstrapAdminPasswordLength: config.adminPassword?.length,
    bootstrapAdminEmailConfigured: Boolean(config.adminEmail),
    emailChallengeSecretConfigured: Boolean(activeRuntimeConfig.emailAuth?.challengeSecret && Buffer.byteLength(activeRuntimeConfig.emailAuth.challengeSecret, "utf8") >= 32),
    emailDeliveryConfigured: emailDeliveryConfigured(activeRuntimeConfig.emailAuth),
    effectiveEmailConfigurationResolved: true,
    host: config.host,
    singleUserPasswordConfigured: Boolean(config.singleUserPassword)
  });
  const dispatcher = await createDispatcher(repo, storage, catalog, config, logger, getRuntimeConfig);
  const checkReadiness = async (): Promise<void> => {
    if (databasePool) await databasePool.query("SELECT 1");
    await dispatcher.checkReady();
  };
  const app = createApp({ repo, storage, catalog, enqueue: dispatcher.enqueue, prepareRetry: dispatcher.prepareRetry, logger, singleUserPassword: config.singleUserPassword, adminPassword: config.adminPassword, adminUsername: config.adminUsername, accessControl, emailAuthentication, maxUploadBytes: config.maxUploadBytes, muse: config.muse, runtimeConfig: config, getRuntimeConfig, databaseSettingsEnabled: Boolean(config.databaseUrl), checkReadiness });
  let server: Awaited<ReturnType<typeof listenHttp>>;
  try {
    server = await listenHttp(app, config.port, config.host);
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    const reason = code === "EADDRINUSE" ? "a porta já está em uso por outro processo"
      : code === "EACCES" ? "sem permissão para usar a porta"
      : error instanceof Error ? error.message : "erro desconhecido";
    logger.error("server_listen_failed", { port: config.port, host: config.host, code, message: `Não foi possível escutar em ${config.host}:${config.port}: ${reason}` });
    process.stderr.write(`PlanVision não iniciou: não foi possível escutar em ${config.host}:${config.port} (${code ?? "erro"}): ${reason}\n`);
    process.exit(1);
  }
  logger.info("server_ready", { address: `http://${config.host}:${config.port}` });
  const metricsPort = config.observability?.metricsWebPort ?? 9464;
  const metricsServer = await startMetricsServer(metricsPort, config.observability?.metricsToken)
    .then((listener) => {
      logger.info("web_metrics_ready", { address: `http://127.0.0.1:${metricsPort}/metrics` });
      return listener;
    })
    .catch((error) => {
      logger.warn("web_metrics_server_start_failed", { port: metricsPort, message: error instanceof Error ? error.message : "erro desconhecido" });
      return undefined;
    });
  const storageCleanupTimer = setInterval(() => {
    void retryPendingAnalysisStorageCleanup({ repo, storage, logger });
  }, 60_000);
  storageCleanupTimer.unref();

  let shutdownPromise: Promise<void> | undefined;
  const shutdown = (): Promise<void> => {
    if (shutdownPromise) return shutdownPromise;
    shutdownPromise = (async () => {
      clearInterval(storageCleanupTimer);
      logger.info("server_draining");
      const serverClosed = new Promise<void>((resolve, reject) => {
        server.close((error) => error ? reject(error) : resolve());
      });
      server.closeIdleConnections();
      await serverClosed;
      try {
        await dispatcher.close();
      } finally {
        try {
          if (metricsServer) await new Promise<void>((resolve, reject) => metricsServer.close((error) => error ? reject(error) : resolve()));
        } finally {
          await closeRepository();
        }
      }
      logger.info("server_stopped");
    })();
    return shutdownPromise;
  };
  const handleShutdown = (): void => {
    void shutdown().catch(() => {
      process.exitCode = 1;
      logger.error("server_shutdown_failed");
    });
  };
  process.once("SIGINT", handleShutdown);
  process.once("SIGTERM", handleShutdown);
}

main().catch((error) => {
  const message = error instanceof Error ? error.message : String(error);
  process.stderr.write(`PlanVision não iniciou: ${message}\n`);
  process.exitCode = 1;
});
