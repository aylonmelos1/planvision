import { assertProductionRequirements, config } from "../config/index";
import { museConfigurationError } from "../adapters/ai/muse";

const NETWORK_TIMEOUT_MS = 15_000;

function safeEndpoint(): string {
  try {
    const url = new URL(config.muse.baseUrl);
    return `${url.origin}${url.pathname.replace(/\/$/, "")}`;
  } catch {
    return "URL inválida";
  }
}

async function checkNetwork(): Promise<void> {
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), NETWORK_TIMEOUT_MS);
  try {
    const response = await fetch(`${config.muse.baseUrl.replace(/\/$/, "")}/models`, {
      method: "GET",
      headers: { Authorization: `Bearer ${config.muse.apiKey}` },
      signal: controller.signal
    });
    if (response.ok) {
      process.stdout.write("Endpoint Muse respondeu corretamente e aceitou a credencial.\n");
      return;
    }
    if (response.status === 401 || response.status === 403) {
      throw new Error(`Muse respondeu HTTP ${response.status}: credencial rejeitada ou sem permissão`);
    }
    if (response.status === 404) {
      throw new Error("Muse respondeu HTTP 404: confira MUSE_BASE_URL e o endpoint da conta");
    }
    throw new Error(`Muse respondeu HTTP ${response.status}: a configuração ou a conta precisa ser conferida`);
  } catch (error) {
    if (error instanceof Error && error.name === "AbortError") {
      throw new Error("o endpoint Muse excedeu o tempo limite de 15 segundos");
    }
    throw error instanceof Error ? error : new Error("não foi possível testar o endpoint Muse");
  } finally {
    clearTimeout(timeout);
  }
}

async function main(): Promise<void> {
  assertProductionRequirements("muse-check", config);
  const issue = config.muse.enabled ? museConfigurationError(config.muse) : undefined;
  process.stdout.write(JSON.stringify({
    enabled: config.muse.enabled,
    endpoint: safeEndpoint(),
    model: config.muse.model,
    apiKeyConfigured: Boolean(config.muse.apiKey),
    configuration: issue ? "invalid" : "valid"
  }, null, 2) + "\n");

  if (!config.muse.enabled) {
    process.stdout.write("Muse está desativado; a análise continuará com o baseline local.\n");
    return;
  }
  if (issue) throw new Error(`Configuração Muse inválida: ${issue}`);
  if (!process.argv.includes("--network")) {
    process.stdout.write("Configuração local válida. Use `npm run muse:check -- --network` para testar a conta sem enviar imagens.\n");
    return;
  }
  await checkNetwork();
}

main().catch((error) => {
  process.stderr.write(`${error instanceof Error ? error.message : String(error)}\n`);
  process.exitCode = 1;
});
