#!/usr/bin/env bash
set -Eeuo pipefail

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

# Permite desfazer a primeira migração do processo legado para o ecosystem do PM2.
legacy_config="$planvision_root/legacy-ecosystem.config.cjs"
if [[ ! -f "$legacy_config" ]]; then
  cat > "$legacy_config" <<'LEGACY'
module.exports = {
  apps: [{
    name: "PlanVision",
    cwd: __dirname,
    script: "/usr/bin/bash",
    args: ["-c", "npm start"],
    interpreter: "none",
    exec_mode: "fork",
    instances: 1,
    autorestart: true,
    env_production: { NODE_ENV: "production" }
  }]
};
LEGACY
  chmod 600 "$legacy_config"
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

rollback() {
  local rollback_config="$legacy_config"
  local rollback_python_binary=""
  if [[ -n "$previous_release" && -f "$planvision_root/releases/$previous_release/ecosystem.config.cjs" ]]; then
    rollback_config="$planvision_root/releases/$previous_release/ecosystem.config.cjs"
  fi
  if [[ -x "$(dirname "$rollback_config")/.venv/bin/python" ]]; then
    rollback_python_binary="$(dirname "$rollback_config")/.venv/bin/python"
  elif [[ -x "$planvision_root/.venv/bin/python" ]]; then
    rollback_python_binary="$planvision_root/.venv/bin/python"
  fi
  printf 'A release não ficou pronta; restaurando a configuração PM2 anterior.\n' >&2
  if env PATH="$(dirname "$node_binary"):$PATH" PLANVISION_NODE_BINARY="$node_binary" \
      PLANVISION_PYTHON_BINARY="$rollback_python_binary" \
      "$pm2_binary" startOrReload "$rollback_config" --env production --update-env \
      && wait_for_readiness; then
    "$pm2_binary" save >/dev/null
    printf 'Configuração anterior restaurada e pronta.\n' >&2
  else
    printf 'A restauração automática não confirmou prontidão; consulte os logs de PlanVision no PM2.\n' >&2
  fi
}

printf 'Recarregando somente o processo PlanVision pelo ecosystem.config.cjs\n'
if ! env PATH="$(dirname "$node_binary"):$PATH" PLANVISION_NODE_BINARY="$node_binary" \
    PLANVISION_PYTHON_BINARY="$PLANVISION_PYTHON_BINARY" \
    "$pm2_binary" startOrReload "$release_dir/ecosystem.config.cjs" --env production --update-env; then
  rollback
  exit 1
fi

if ! wait_for_readiness; then
  rollback
  exit 1
fi

"$pm2_binary" save >/dev/null
marker_tmp="$release_marker.tmp.$$"
printf '%s\n' "$release_id" > "$marker_tmp"
chmod 600 "$marker_tmp"
mv -f "$marker_tmp" "$release_marker"

printf 'PlanVision pronto pela release %s; .env e data persistente foram preservados.\n' "$release_sha"
