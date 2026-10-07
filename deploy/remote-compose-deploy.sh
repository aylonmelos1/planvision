#!/usr/bin/env bash
set -Eeuo pipefail

release_sha="${1:?Informe o SHA da release}"
image_name="${2:?Informe o nome da imagem}"
ghcr_user="${3:?Informe o usuário do GitHub Actions}"

[[ "$release_sha" =~ ^[0-9a-f]{40}$ ]] || { echo "SHA de release inválido" >&2; exit 2; }
[[ "$image_name" =~ ^ghcr\.io/[a-z0-9_.-]+/[a-z0-9_.-]+$ ]] || { echo "Nome de imagem inválido" >&2; exit 2; }
[[ "$ghcr_user" =~ ^[A-Za-z0-9-]+$ ]] || { echo "Usuário do registry inválido" >&2; exit 2; }
read -r ghcr_token || { echo "Token temporário do registry ausente" >&2; exit 2; }
[[ -n "$ghcr_token" ]] || { echo "Token temporário do registry vazio" >&2; exit 2; }

planvision_root="$HOME/planvision"
release_dir="$planvision_root/releases/$release_sha"
compose_file="$release_dir/compose.production.yml"
runtime_env_file="$planvision_root/shared/.env.production"
[[ -f "$compose_file" ]] || { echo "Arquivo Compose não encontrado na release" >&2; exit 2; }
[[ -f "$runtime_env_file" ]] || { echo "Arquivo $runtime_env_file ausente. Configure o ambiente de produção uma vez no servidor antes do primeiro deploy." >&2; exit 2; }
chmod 600 "$runtime_env_file"

task_docker_config="$(mktemp -d "$HOME/.planvision-docker-config.XXXXXX")"
cleanup() {
  docker --config "$task_docker_config" logout ghcr.io >/dev/null 2>&1 || true
  rm -f -- "$task_docker_config/config.json"
  rmdir -- "$task_docker_config" 2>/dev/null || true
  unset ghcr_token
}
trap cleanup EXIT

printf '%s' "$ghcr_token" | docker --config "$task_docker_config" login ghcr.io --username "$ghcr_user" --password-stdin >/dev/null
unset ghcr_token

export PLANVISION_IMAGE_NAME="$image_name"
export PLANVISION_IMAGE_TAG="sha-$release_sha"
export PLANVISION_RUNTIME_ENV_FILE="$runtime_env_file"
compose=(docker --config "$task_docker_config" compose --project-name planvision-production --file "$compose_file" --env-file "$runtime_env_file")

"${compose[@]}" config --quiet
printf 'Baixando imagem da release %s\n' "$release_sha"
"${compose[@]}" pull api worker
printf 'Atualizando API e worker; uma análise ativa pode concluir antes da troca do worker.\n'
"${compose[@]}" up --detach --no-build

for attempt in $(seq 1 90); do
  api_id="$("${compose[@]}" ps --quiet api)"
  if [[ -n "$api_id" ]]; then
    health="$(docker --config "$task_docker_config" inspect --format '{{if .State.Health}}{{.State.Health.Status}}{{else}}{{.State.Status}}{{end}}' "$api_id" 2>/dev/null || true)"
    if [[ "$health" == healthy ]]; then
      printf 'API pronta e worker iniciado na release %s\n' "$release_sha"
      exit 0
    fi
    if [[ "$health" == unhealthy || "$health" == exited || "$health" == dead ]]; then
      echo "API não ficou pronta; consulte 'docker compose --project-name planvision-production ps' e os logs no servidor." >&2
      exit 1
    fi
  fi
  if ((attempt % 6 == 0)); then
    printf 'Aguardando prontidão da API (%s/90)\n' "$attempt"
  fi
  sleep 10
done

echo "Tempo limite aguardando /readyz. Os containers continuam disponíveis para diagnóstico." >&2
"${compose[@]}" ps --all
exit 1
