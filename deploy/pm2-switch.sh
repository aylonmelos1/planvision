#!/usr/bin/env bash
# Funções de troca de release no PM2. Feito para ser carregado com `source`.
# O startOrReload recarrega pelo nome e mantém o cwd/script da primeira release,
# então, quando o diretório da release muda, o app é apagado (shutdown gracioso
# até kill_timeout) e recriado a partir do ecosystem da release alvo.
#
# Variáveis esperadas: pm2_binary, node_binary.
# Opcional: função pm2_switch_before_web_start (ex.: ensure_port_free), chamada
# depois do delete e antes do start de planvision-web.

# shellcheck disable=SC2154
pm2_switch_run() {
  env PATH="$(dirname "$node_binary"):$PATH" "$pm2_binary" "$@"
}

# cwd registrado no PM2 para o app; vazio se o app não existe.
pm2_app_cwd() {
  local name="$1" state
  state="$(pm2_switch_run jlist 2>/dev/null)" || return 1
  printf '%s' "$state" | "$node_binary" -e '
    const apps = JSON.parse(require("node:fs").readFileSync(0, "utf8"));
    const app = apps.find((entry) => entry.name === process.argv[1]);
    process.stdout.write((app?.pm2_env?.pm_cwd || "").replace(/\/+$/, ""));
  ' "$name"
}

# pm2_switch_app <ecosystem> <diretório da release> <app>
pm2_switch_app() {
  local config="$1" target_dir="${2%/}" app="$3" current_cwd
  current_cwd="$(pm2_app_cwd "$app")" || { printf 'Não foi possível ler o cwd de %s no PM2.\n' "$app" >&2; return 1; }
  if [[ -n "$current_cwd" && "$current_cwd" == "$target_dir" ]]; then
    printf '%s já roda em %s; recarregando.\n' "$app" "$target_dir"
    pm2_switch_run startOrReload "$config" --only "$app" --env production --update-env
    return
  fi
  if [[ -n "$current_cwd" ]]; then
    printf 'Recriando %s: cwd %s -> %s (aguarda encerramento gracioso).\n' "$app" "$current_cwd" "$target_dir"
    pm2_switch_run delete "$app" || return 1
  else
    printf 'Iniciando %s em %s.\n' "$app" "$target_dir"
  fi
  if [[ "$app" == planvision-web || "$app" == PlanVision ]] && declare -F pm2_switch_before_web_start >/dev/null; then
    pm2_switch_before_web_start || return 1
  fi
  pm2_switch_run start "$config" --only "$app" --env production --update-env
}

# pm2_switch_release <ecosystem> <diretório da release> <app>...
# Ordem dada pelo chamador: worker primeiro (o web antigo segue atendendo
# durante o drain) e web por último (indisponibilidade de segundos).
pm2_switch_release() {
  local config="$1" target_dir="$2" app
  shift 2
  for app in "$@"; do
    pm2_switch_app "$config" "$target_dir" "$app" || return 1
  done
}
