#!/usr/bin/env bash
set -Eeuo pipefail

script_dir="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
# shellcheck source=deploy/pm2-switch.sh
source "$script_dir/pm2-switch.sh"

release_sha="${1:?Informe o SHA da release}"
release_id="${2:?Informe o identificador da release}"

[[ "$release_sha" =~ ^[0-9a-f]{40}$ ]] || { echo "SHA de release inválido" >&2; exit 2; }
[[ "$release_id" =~ ^[0-9a-f]{40}-[0-9]+-[0-9]+$ ]] || { echo "Identificador de release inválido" >&2; exit 2; }

planvision_root="$HOME/planvision"
release_dir="$planvision_root/releases/$release_id"
runtime_env_file="$planvision_root/.env"
persistent_data="$planvision_root/data"
release_marker="$planvision_root/.current_release"
python_environments="$planvision_root/python-envs"

[[ -f "$release_dir/package.json" && -f "$release_dir/ecosystem.config.cjs" ]] || { echo "Arquivos da release incompletos" >&2; exit 2; }
[[ -f "$runtime_env_file" ]] || { echo "Arquivo $runtime_env_file ausente; configure o ambiente de produção no servidor." >&2; exit 2; }
[[ -d "$persistent_data" ]] || { echo "Diretório persistente $persistent_data ausente; o deploy não vai criar um diretório vazio no lugar dos dados atuais." >&2; exit 2; }

mkdir -p "$planvision_root/releases" "$python_environments"

# Cada release usa seu próprio código e dependências; .env e data continuam no caminho persistente atual.
rm -rf -- "$release_dir/data"
ln -s "$persistent_data" "$release_dir/data"
ln -s "$runtime_env_file" "$release_dir/.env"

export NVM_DIR="$HOME/.nvm"
[[ -s "$NVM_DIR/nvm.sh" ]] || { echo "NVM não encontrado em $NVM_DIR" >&2; exit 2; }
# shellcheck source=/dev/null
source "$NVM_DIR/nvm.sh"

node_version="$(tr -d '[:space:]' < "$release_dir/.nvmrc")"
[[ "$node_version" =~ ^22\.[0-9]+\.[0-9]+$ ]] || { echo "Versão Node inválida em .nvmrc" >&2; exit 2; }
nvm install "$node_version" --no-progress >/dev/null
nvm use "$node_version" >/dev/null
node_binary="$(command -v node)"
npm_binary="$(command -v npm)"
export PLANVISION_NODE_BINARY="$node_binary"
# Identidade da release em execução: o ecosystem repassa isso aos dois apps e /readyz a devolve.
export PLANVISION_BUILD_ID="$release_id"

pm2_binary="$(find "$NVM_DIR/versions/node" -path '*/bin/pm2' -print 2>/dev/null | sort -V | tail -n 1)"
[[ -n "$pm2_binary" ]] || { echo "PM2 não encontrado nas instalações Node do usuário" >&2; exit 2; }

python_lock_hash="$(sha256sum "$release_dir/python_worker/requirements.txt" | awk '{print $1}')"
python_version="$(tr -d '[:space:]' < "$release_dir/.python-version")"
[[ "$python_version" == 3.11 ]] || { echo "Versão Python inválida em .python-version" >&2; exit 2; }
python_environment="$python_environments/py${python_version//./}-$python_lock_hash"

printf 'Preparando código, Python e dependências da release %s\n' "$release_sha"
cd "$release_dir"
PLANVISION_PYTHON_ENV="$python_environment" "$npm_binary" run install:all -- --production
[[ -x "$python_environment/bin/python" ]] || { echo "O instalador não deixou um ambiente Python funcional em $python_environment" >&2; exit 2; }
ln -s "$python_environment" "$release_dir/.venv"

nvm use "$node_version" >/dev/null
node_binary="$(command -v node)"
export PLANVISION_NODE_BINARY="$node_binary"
export PLANVISION_PYTHON_BINARY="$release_dir/.venv/bin/python"
pm2_binary="$(find "$NVM_DIR/versions/node" -path '*/bin/pm2' -print 2>/dev/null | sort -V | tail -n 1)"
[[ -n "$pm2_binary" ]] || { echo "PM2 não encontrado nas instalações Node do usuário" >&2; exit 2; }

port="$("$node_binary" - "$release_dir" <<'NODE'
const path = require("node:path");
const releaseDir = process.argv[2];
const dotenv = require(path.join(releaseDir, "node_modules", "dotenv"));
dotenv.config({ path: path.join(releaseDir, ".env"), quiet: true });
const rawPort = process.env.PORT || "3000";
if (!/^\d+$/.test(rawPort) || Number(rawPort) < 1 || Number(rawPort) > 65535) process.exit(2);
const host = process.env.HOST || "127.0.0.1";
if (!["127.0.0.1", "localhost", "0.0.0.0", "::", "::1"].includes(host)) process.exit(2);
process.stdout.write(rawPort);
NODE
)" || { echo "PORT/HOST no .env não são válidos para a verificação local de prontidão" >&2; exit 2; }

health_url="http://127.0.0.1:$port/readyz"
previous_release=""
if [[ -f "$release_marker" ]]; then
  IFS= read -r previous_release < "$release_marker" || true
  [[ "$previous_release" =~ ^[0-9a-f]{40}-[0-9]+-[0-9]+$ ]] || { echo "Marcador da release anterior inválido" >&2; exit 2; }
fi

# Localiza a configuração atual para poder restaurá-la se a nova topologia falhar.
if ! env PATH="$(dirname "$node_binary"):$PATH" "$pm2_binary" ping >/dev/null 2>&1; then
  echo "Não foi possível iniciar ou acessar o daemon PM2" >&2
  exit 2
fi
if ! pm2_state="$(env PATH="$(dirname "$node_binary"):$PATH" "$pm2_binary" jlist 2>/dev/null)"; then
  echo "Não foi possível ler os processos PM2 atuais" >&2
  exit 2
fi
if ! printf '%s' "$pm2_state" | "$node_binary" -e '
  try {
    const apps = JSON.parse(require("node:fs").readFileSync(0, "utf8"));
    if (!Array.isArray(apps)) process.exit(1);
  } catch {
    process.exit(1);
  }
'; then
  echo "A lista atual do PM2 não contém JSON válido; deploy interrompido antes de alterar os processos" >&2
  exit 2
fi
running_app_cwd="$(printf '%s' "$pm2_state" | "$node_binary" -e '
  const apps = JSON.parse(require("node:fs").readFileSync(0, "utf8"));
  const app = apps.find((entry) => ["PlanVision", "planvision-web"].includes(entry.name));
  process.stdout.write(app?.pm2_env?.pm_cwd || "");
')"
legacy_process_present="$(printf '%s' "$pm2_state" | "$node_binary" -e '
  const apps = JSON.parse(require("node:fs").readFileSync(0, "utf8"));
  process.stdout.write(apps.some((entry) => entry.name === "PlanVision") ? "true" : "false");
')"

# PIDs do app legado e dos apps atuais, lidos ANTES de qualquer delete (depois o PM2 perde a referência).
read_pm2_pids() {
  printf '%s' "$pm2_state" | "$node_binary" -e '
    const names = process.argv.slice(1);
    const apps = JSON.parse(require("node:fs").readFileSync(0, "utf8"));
    const pids = apps.filter((entry) => names.includes(entry.name)).map((entry) => entry.pid).filter((pid) => Number.isSafeInteger(pid) && pid > 0);
    process.stdout.write(pids.join(" "));
  ' "$@"
}
legacy_pids="$(read_pm2_pids PlanVision)"
managed_pids="$(read_pm2_pids planvision-web planvision-worker)"

previous_config=""
previous_code_dir=""
rollback_worker_name=""
if [[ -n "$previous_release" && -f "$planvision_root/releases/$previous_release/ecosystem.config.cjs" ]]; then
  previous_config="$planvision_root/releases/$previous_release/ecosystem.config.cjs"
  previous_code_dir="$planvision_root/releases/$previous_release"
elif [[ -n "$running_app_cwd" && -f "$running_app_cwd/ecosystem.config.cjs" ]]; then
  previous_config="$running_app_cwd/ecosystem.config.cjs"
  previous_code_dir="$running_app_cwd"
fi

if [[ -z "$previous_config" && "$legacy_process_present" == true && -n "$running_app_cwd" \
    && -f "$running_app_cwd/package.json" && -f "$running_app_cwd/dist/src/runtime/server.js" ]]; then
  # Compatibilidade com o app PM2 antigo quando a release não guardava o ecosystem.
  legacy_config="$planvision_root/legacy-ecosystem.config.cjs"
  "$node_binary" - "$legacy_config" "$running_app_cwd" <<'NODE'
const fs = require("node:fs");
const [target, cwd] = process.argv.slice(2);
const source = `const path = require("node:path");
module.exports = { apps: [{
  name: "PlanVision",
  cwd: ${JSON.stringify(cwd)},
  script: "dist/src/runtime/server.js",
  interpreter: process.env.PLANVISION_NODE_BINARY || process.execPath,
  exec_mode: "fork",
  instances: 1,
  autorestart: true,
  wait_ready: false,
  kill_timeout: 31 * 60 * 1000,
  time: true,
  merge_logs: true,
  out_file: path.join(process.env.HOME || ${JSON.stringify(cwd)}, ".pm2", "logs", "planvision-out.log"),
  error_file: path.join(process.env.HOME || ${JSON.stringify(cwd)}, ".pm2", "logs", "planvision-error.log"),
  env_production: {
    NODE_ENV: "production",
    RUN_EMBEDDED_WORKER: "true",
    PYTHON_BINARY: process.env.PLANVISION_PYTHON_BINARY || path.join(${JSON.stringify(cwd)}, ".venv", "bin", "python")
  }
}] };\n`;
fs.writeFileSync(target, source, { mode: 0o600 });
NODE
  previous_config="$legacy_config"
  previous_code_dir="$running_app_cwd"
fi

if [[ -n "$previous_config" ]]; then
  rollback_worker_name="$("$node_binary" - "$previous_config" <<'NODE'
const config = require(process.argv[2]);
const worker = config.apps?.find((app) => app.name === "planvision-worker");
const legacy = config.apps?.find((app) => app.name === "PlanVision");
if (worker) process.stdout.write(worker.name);
else if (legacy) process.stdout.write(legacy.name);
NODE
)"
fi

wait_for_readiness() {
  for attempt in $(seq 1 90); do
    if "$node_binary" -e 'fetch(process.argv[1]).then((response) => process.exit(response.ok ? 0 : 1)).catch(() => process.exit(1))' "$health_url"; then
      return 0
    fi
    if ((attempt % 6 == 0)); then
      printf 'Aguardando prontidão local (%s/90)\n' "$attempt"
    fi
    sleep 10
  done
  return 1
}

pid_alive() {
  kill -0 "$1" 2>/dev/null
}

wait_for_pid_exit() {
  local pid="$1" timeout_seconds="$2" waited=0
  while pid_alive "$pid" && ((waited < timeout_seconds)); do
    sleep 1
    waited=$((waited + 1))
  done
  ! pid_alive "$pid"
}

# Um PID só é alvo se ainda for um node com cwd dentro de $planvision_root (protege contra reuso de PID).
pid_is_planvision_node() {
  local pid="$1" cwd cmd_line argv0
  cwd="$(readlink "/proc/$pid/cwd" 2>/dev/null || true)"
  [[ -n "$cwd" && ( "$cwd" == "$planvision_root" || "$cwd" == "$planvision_root"/* ) ]] || return 1
  cmd_line="$(tr '\0' ' ' < "/proc/$pid/cmdline" 2>/dev/null || true)"
  argv0="${cmd_line%% *}"
  [[ "${argv0##*/}" =~ ^node[0-9.]*$ ]]
}

# SIGTERM, espera até 30s e só então SIGKILL. Reconfere a identidade antes de cada sinal.
terminate_pid() {
  local pid="$1" reason="$2"
  pid_alive "$pid" || return 0
  if ! pid_is_planvision_node "$pid"; then
    printf 'Processo %s não é mais um node do PlanVision (PID reaproveitado?); nada será enviado.\n' "$pid" >&2
    return 0
  fi
  printf 'Enviando SIGTERM ao processo %s (%s).\n' "$pid" "$reason" >&2
  kill -TERM "$pid" 2>/dev/null || true
  if wait_for_pid_exit "$pid" 30; then
    return 0
  fi
  if ! pid_is_planvision_node "$pid"; then
    printf 'Processo %s mudou de identidade antes do SIGKILL; nada será enviado.\n' "$pid" >&2
    return 0
  fi
  printf 'Processo %s não encerrou em 30s; enviando SIGKILL.\n' "$pid" >&2
  kill -KILL "$pid" 2>/dev/null || true
  wait_for_pid_exit "$pid" 10 || { printf 'Processo %s continua vivo após SIGKILL.\n' "$pid" >&2; return 1; }
}

# PIDs escutando em TCP na porta; "unknown" quando há listener mas não dá para identificar o dono.
port_listener_pids() {
  local listing pids
  if command -v ss >/dev/null 2>&1; then
    listing="$(ss -H -ltnp "sport = :$port" 2>/dev/null || true)"
    [[ -n "$listing" ]] || return 0
    pids="$(printf '%s' "$listing" | grep -o 'pid=[0-9]*' | cut -d= -f2 | sort -u | tr '\n' ' ' || true)"
    printf '%s' "${pids:-unknown}"
  elif command -v lsof >/dev/null 2>&1; then
    pids="$(lsof -t -nP -iTCP:"$port" -sTCP:LISTEN 2>/dev/null | sort -u | tr '\n' ' ' || true)"
    printf '%s' "$pids"
  elif (exec 3<>"/dev/tcp/127.0.0.1/$port") 2>/dev/null; then
    printf 'unknown'
  fi
}

pid_in_list() {
  local needle="$1" item
  for item in ${2:-}; do
    [[ "$item" == "$needle" ]] && return 0
  done
  return 1
}

# Garante que a porta do app esteja livre antes de subir planvision-web.
# Processo do PlanVision (cwd dentro de $planvision_root) é encerrado; processo alheio aborta o deploy.
ensure_port_free() {
  local listeners pid cwd
  listeners="$(port_listener_pids)"
  [[ -n "${listeners// /}" ]] || { printf 'Porta %s livre.\n' "$port"; return 0; }
  if [[ "$listeners" == unknown ]]; then
    printf 'A porta %s está ocupada, mas não foi possível identificar o processo dono; deploy interrompido sem encerrar nada.\n' "$port" >&2
    return 1
  fi
  for pid in $listeners; do
    # Apps que o PM2 ainda gerencia são recarregados pelo próprio startOrReload.
    if pid_in_list "$pid" "$managed_pids"; then
      continue
    fi
    cwd="$(readlink "/proc/$pid/cwd" 2>/dev/null || true)"
    if pid_is_planvision_node "$pid"; then
      printf 'Processo remanescente do PlanVision (pid %s, cwd %s) ainda ocupa a porta %s.\n' "$pid" "$cwd" "$port" >&2
      terminate_pid "$pid" "remanescente do PlanVision na porta $port" || return 1
    else
      printf 'A porta %s é usada pelo processo %s (cwd %s), que não pertence ao PlanVision; deploy interrompido sem encerrá-lo.\n' "$port" "$pid" "${cwd:-desconhecido}" >&2
      return 1
    fi
  done
  listeners="$(port_listener_pids)"
  for pid in $listeners; do
    pid_in_list "$pid" "$managed_pids" && continue
    printf 'A porta %s continua ocupada (%s) após encerrar os processos do PlanVision.\n' "$port" "$pid" >&2
    return 1
  done
  printf 'Porta %s livre.\n' "$port"
}

rollback() {
  local rollback_python_binary=""
  if [[ -x "$previous_code_dir/.venv/bin/python" ]]; then
    rollback_python_binary="$previous_code_dir/.venv/bin/python"
  elif [[ -x "$planvision_root/.venv/bin/python" ]]; then
    rollback_python_binary="$planvision_root/.venv/bin/python"
  fi
  printf 'A release não passou nas verificações; restaurando a configuração PM2 anterior.\n' >&2
  "$pm2_binary" delete planvision-web >/dev/null 2>&1 || true
  "$pm2_binary" delete planvision-worker >/dev/null 2>&1 || true
  "$pm2_binary" delete PlanVision >/dev/null 2>&1 || true
  managed_pids=""
  ensure_port_free || printf 'A porta %s não ficou livre; a restauração pode falhar.\n' "$port" >&2
  # shellcheck disable=SC2030
  local rollback_apps=(planvision-worker planvision-web)
  [[ "$rollback_worker_name" == PlanVision ]] && rollback_apps=(PlanVision)
  if [[ -n "$previous_config" && -n "$rollback_worker_name" ]] \
      && ( export PLANVISION_NODE_BINARY="$node_binary" PLANVISION_BUILD_ID="${previous_release:-}" \
        PLANVISION_PYTHON_BINARY="$rollback_python_binary"; \
        pm2_switch_release "$previous_config" "$previous_code_dir" "${rollback_apps[@]}" ) \
      && wait_for_readiness \
      && PM2_BINARY="$pm2_binary" PM2_WORKER_NAME="$rollback_worker_name" \
        "$release_dir/deploy/smoke-test.sh" "http://127.0.0.1:$port"; then
    "$pm2_binary" save >/dev/null
    printf 'Configuração anterior restaurada e passou no smoke test.\n' >&2
  else
    printf 'A restauração automática não confirmou prontidão; consulte os logs dos processos PlanVision no PM2.\n' >&2
  fi
}

if [[ "$legacy_process_present" == true ]]; then
  printf 'Encerrando o app PlanVision legado antes de abrir a porta para planvision-web.\n'
  if ! "$pm2_binary" delete PlanVision; then
    rollback
    exit 1
  fi
  # O PM2 pode perder o processo sem matá-lo; confirma pelo PID capturado antes do delete.
  for legacy_pid in $legacy_pids; do
    printf 'Aguardando o processo legado %s encerrar.\n' "$legacy_pid"
    if ! wait_for_pid_exit "$legacy_pid" 60; then
      if ! terminate_pid "$legacy_pid" "app PlanVision legado sobreviveu ao pm2 delete"; then
        rollback
        exit 1
      fi
    fi
  done
fi

# A lista de PIDs gerenciados pode ter mudado durante a instalação; relê antes de checar a porta.
if refreshed_state="$(env PATH="$(dirname "$node_binary"):$PATH" "$pm2_binary" jlist 2>/dev/null)"; then
  pm2_state="$refreshed_state"
  managed_pids="$(read_pm2_pids planvision-web planvision-worker)"
fi

if ! ensure_port_free; then
  if [[ "$legacy_process_present" == true ]]; then
    rollback
  else
    printf 'A porta %s não está livre; deploy abortado antes de alterar o PM2 (web e worker atuais continuam rodando).\n' "$port" >&2
  fi
  exit 1
fi

# Depois do delete do web, a porta precisa estar livre antes do start; o app apagado não é mais gerenciado.
pm2_switch_before_web_start() {
  managed_pids=""
  ensure_port_free
}

printf 'Trocando planvision-worker e planvision-web para a release %s (recriação quando o diretório muda).\n' "$release_id"
if ! pm2_switch_release "$release_dir/ecosystem.config.cjs" "$release_dir" planvision-worker planvision-web; then
  rollback
  exit 1
fi

if ! wait_for_readiness; then
  rollback
  exit 1
fi

if ! PM2_BINARY="$pm2_binary" "$release_dir/deploy/smoke-test.sh" "http://127.0.0.1:$port" "$release_id"; then
  rollback
  exit 1
fi

if ! "$pm2_binary" save >/dev/null; then
  rollback
  exit 1
fi

marker_tmp="$release_marker.tmp.$$"
printf '%s\n' "$release_id" > "$marker_tmp"
chmod 600 "$marker_tmp"
mv -f "$marker_tmp" "$release_marker"

printf 'planvision-web e planvision-worker passaram no smoke test pela release %s; .env e data persistente foram preservados.\n' "$release_sha"
