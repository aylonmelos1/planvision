#!/usr/bin/env bash
set -Eeuo pipefail

base_url="${1:?Uso: deploy/smoke-test.sh <base_url> [build_id_esperado]}"
expected_build_id="${2:-${EXPECTED_BUILD_ID:-}}"
pm2_binary="${PM2_BINARY:-pm2}"
worker_name="${PM2_WORKER_NAME:-planvision-worker}"

node - "$base_url" "$expected_build_id" <<'NODE'
const fail = (message) => {
  console.error(message);
  process.exit(1);
};
let base;
try {
  base = new URL(process.argv[2]);
} catch {
  fail('URL base do smoke test inválida.');
}
if (!['http:', 'https:'].includes(base.protocol) || base.username || base.password) {
  fail('URL base do smoke test inválida.');
}

const expectedBuildId = process.argv[3] || '';

const checks = [
  { path: '/healthz', label: '/healthz', valid: (response) => response.status === 200 },
  {
    path: '/readyz', label: '/readyz', valid: async (response) => {
      if (response.status !== 200) return false;
      if (!expectedBuildId) return true;
      let body;
      try {
        body = await response.json();
      } catch {
        fail('/readyz: resposta sem JSON válido; não foi possível confirmar o build em execução.');
      }
      const reported = body?.build?.buildId;
      if (reported !== expectedBuildId) {
        fail(`/readyz: o processo que respondeu reporta o build "${reported ?? 'ausente'}", esperado "${expectedBuildId}". Outro processo pode estar ocupando a porta.`);
      }
      return true;
    }
  },
  {
    path: '/login', label: '/login', valid: async (response) => {
      if (response.status !== 200 || !response.headers.get('content-type')?.includes('text/html')) return false;
      return /<html\b|<!doctype\s+html/i.test(await response.text());
    }
  },
  {
    path: '/api/v1/analyses', label: 'API protegida',
    valid: (response) => response.status === 401
  }
];

for (const check of checks) {
  let response;
  try {
    response = await fetch(new URL(check.path, base), {
      redirect: 'manual',
      signal: AbortSignal.timeout(10_000)
    });
  } catch (error) {
    fail(`${check.label}: falha de conexão (${error instanceof Error ? error.message : 'erro desconhecido'}).`);
  }
  const valid = await check.valid(response);
  if (!valid) fail(`${check.label}: resposta inesperada (HTTP ${response.status}).`);
  console.log(`OK ${check.label} (HTTP ${response.status})`);
}
NODE

read_worker_state() {
  local pm2_state
  if ! pm2_state="$("$pm2_binary" jlist 2>/dev/null)"; then
    echo "Não foi possível consultar os processos PM2." >&2
    return 1
  fi
  printf '%s' "$pm2_state" | node -e '
  let processes;
  try {
    processes = JSON.parse(require("node:fs").readFileSync(0, "utf8"));
  } catch {
    console.error("Não foi possível ler a lista de processos do PM2.");
    process.exit(2);
  }
  if (!Array.isArray(processes)) {
    console.error("A lista de processos do PM2 tem formato inválido.");
    process.exit(2);
  }
  const workerName = process.argv[1];
  const worker = processes.find((process) => process.name === workerName);
  if (worker?.pm2_env?.status !== "online") {
    console.error("Worker " + workerName + " não está online no PM2.");
    process.exit(1);
  }
  if (!Number.isSafeInteger(worker.pm2_env.restart_time) || worker.pm2_env.restart_time < 0) {
    console.error("PM2 não informou um contador de reinícios válido para " + workerName + ".");
    process.exit(2);
  }
  process.stdout.write(String(worker.pm2_env.restart_time));
' "$worker_name"
}

initial_restart_count="$(read_worker_state)" || {
  echo "Smoke test falhou: o worker PM2 não está online." >&2
  exit 1
}
sleep 6
final_restart_count="$(read_worker_state)" || {
  echo "Smoke test falhou: o worker PM2 não permaneceu online." >&2
  exit 1
}
if [[ "$initial_restart_count" != "$final_restart_count" ]]; then
  echo "Smoke test falhou: o worker PM2 reiniciou durante a verificação de estabilidade." >&2
  exit 1
fi
echo "OK worker $worker_name online e estável no PM2 por 6 segundos"
