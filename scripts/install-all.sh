#!/usr/bin/env bash
set -Eeuo pipefail

project_root="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
node_version="$(tr -d '[:space:]' < "$project_root/.nvmrc")"
python_version="$(tr -d '[:space:]' < "$project_root/.python-version")"
uv_version="0.11.19"
python_environment="${PLANVISION_PYTHON_ENV:-$project_root/.venv}"
production_install=false

usage() {
  cat <<'USAGE'
Uso: npm run install:all [-- --production]

Prepara o runtime Node do .nvmrc, instala dependências Node e Python,
instala ferramentas do leitor de PDF em Ubuntu/Debian e compila o app.

PLANVISION_PYTHON_ENV define onde criar o ambiente Python persistente.
--production também remove as dependências de desenvolvimento do Node.
USAGE
}

for argument in "$@"; do
  case "$argument" in
    --production) production_install=true ;;
    --help|-h) usage; exit 0 ;;
    *) printf 'Opção desconhecida: %s\n' "$argument" >&2; usage >&2; exit 2 ;;
  esac
done

[[ "$node_version" =~ ^22\.[0-9]+\.[0-9]+$ ]] || {
  printf 'Versão Node inválida em %s/.nvmrc\n' "$project_root" >&2
  exit 2
}
[[ "$python_version" == 3.11 ]] || {
  printf 'Versão Python incompatível em %s/.python-version: esperado 3.11.\n' "$project_root" >&2
  exit 2
}

install_system_packages() {
  local os_id=""
  local glib_package="libglib2.0-0"
  local missing_packages=()
  local package

  if [[ -r /etc/os-release ]]; then
    # shellcheck disable=SC1091
    . /etc/os-release
    os_id="${ID:-}"
  fi

  [[ "$os_id" == ubuntu || "$os_id" == debian ]] || {
    printf 'install:all prepara pacotes do sistema em Ubuntu/Debian; sistema identificado: %s.\n' "${os_id:-desconhecido}" >&2
    exit 2
  }
  command -v apt-get >/dev/null || {
    echo 'apt-get não encontrado; instale manualmente Python venv, Poppler e Tesseract.' >&2
    exit 2
  }

  if ! apt-cache show "$glib_package" >/dev/null 2>&1; then
    glib_package="libglib2.0-0t64"
  fi

  for package in python3-venv poppler-utils tesseract-ocr tesseract-ocr-por libgl1 "$glib_package" libgomp1; do
    if ! dpkg-query -W -f='${db:Status-Status}' "$package" 2>/dev/null | grep -qx installed; then
      missing_packages+=("$package")
    fi
  done

  if ! command -v pdfinfo >/dev/null || ! command -v pdftohtml >/dev/null || ! command -v pdftoppm >/dev/null; then
    [[ " ${missing_packages[*]} " == *" poppler-utils "* ]] || missing_packages+=(poppler-utils)
  fi
  if ! command -v tesseract >/dev/null || ! tesseract --list-langs 2>/dev/null | grep -qx por; then
    [[ " ${missing_packages[*]} " == *" tesseract-ocr "* ]] || missing_packages+=(tesseract-ocr)
    [[ " ${missing_packages[*]} " == *" tesseract-ocr-por "* ]] || missing_packages+=(tesseract-ocr-por)
  fi

  if ((${#missing_packages[@]} == 0)); then
    echo 'Ferramentas de sistema para leitura de PDF já estão instaladas.'
    return
  fi

  local privilege=()
  if [[ "$(id -u)" != 0 ]]; then
    command -v sudo >/dev/null || {
      printf 'Faltam pacotes do sistema (%s); execute com sudo ou instale-os antes.\n' "${missing_packages[*]}" >&2
      exit 2
    }
    privilege=(sudo)
  fi

  printf 'Instalando pacotes do sistema: %s\n' "${missing_packages[*]}"
  "${privilege[@]}" apt-get update
  "${privilege[@]}" apt-get install -y --no-install-recommends "${missing_packages[@]}"
}

configure_node() {
  local nvm_directory="${NVM_DIR:-$HOME/.nvm}"
  if [[ -s "$nvm_directory/nvm.sh" ]]; then
    export NVM_DIR="$nvm_directory"
    # shellcheck source=/dev/null
    source "$NVM_DIR/nvm.sh"
    nvm install "$node_version" --no-progress
    nvm use "$node_version"
  else
    local current_node
    current_node="$(node -p 'process.versions.node' 2>/dev/null || true)"
    [[ "$current_node" == "$node_version" ]] || {
      printf 'NVM não encontrado e Node ativo (%s) difere de %s/.nvmrc (%s).\n' "${current_node:-ausente}" "$project_root" "$node_version" >&2
      exit 2
    }
  fi

  local current_node
  current_node="$(node -p 'process.versions.node')"
  [[ "$current_node" == "$node_version" ]] || {
    printf 'Node selecionado (%s) não corresponde ao .nvmrc (%s).\n' "$current_node" "$node_version" >&2
    exit 2
  }
  command -v npm >/dev/null || { echo 'npm não encontrado após selecionar o Node.' >&2; exit 2; }
}

install_python_environment() {
  local system_python
  local tool_home
  local uv_environment
  local uv_binary

  system_python="$(command -v python3)"
  tool_home="${PLANVISION_TOOLCHAIN_HOME:-${XDG_DATA_HOME:-$HOME/.local/share}/planvision/toolchains}"
  uv_environment="$tool_home/uv-$uv_version"
  uv_binary="$uv_environment/bin/uv"

  if [[ ! -x "$uv_binary" ]]; then
    mkdir -p "$tool_home"
    printf 'Preparando uv %s em %s\n' "$uv_version" "$uv_environment"
    "$system_python" -m venv --clear "$uv_environment"
    "$uv_environment/bin/python" -m pip install --disable-pip-version-check --no-input "uv==$uv_version"
  fi

  "$uv_binary" --version | grep -Fq "uv $uv_version" || {
    printf 'A versão do uv em %s não corresponde à versão fixada %s.\n' "$uv_binary" "$uv_version" >&2
    exit 2
  }

  printf 'Garantindo Python %s e sincronizando %s\n' "$python_version" "$python_environment"
  "$uv_binary" python install "$python_version"
  mkdir -p "$(dirname "$python_environment")"

  if [[ -x "$python_environment/bin/python" ]]; then
    local environment_version
    environment_version="$("$python_environment/bin/python" -c 'import sys; print(f"{sys.version_info.major}.{sys.version_info.minor}")')"
    if [[ "$environment_version" != "$python_version" ]]; then
      [[ ! -L "$python_environment" ]] || {
        printf 'O ambiente Python existente é um link simbólico com versão %s; ajuste PLANVISION_PYTHON_ENV.\n' "$environment_version" >&2
        exit 2
      }
      printf 'Recriando ambiente Python existente da versão %s para 3.11.\n' "$environment_version"
      "$uv_binary" venv --clear --python "$python_version" "$python_environment"
    fi
  elif [[ -e "$python_environment" || -L "$python_environment" ]]; then
    printf 'O caminho Python existe, mas não contém bin/python executável: %s\n' "$python_environment" >&2
    exit 2
  else
    "$uv_binary" venv --python "$python_version" "$python_environment"
  fi

  "$uv_binary" pip sync --python "$python_environment/bin/python" "$project_root/python_worker/requirements.txt"
  "$python_environment/bin/python" - <<'PY'
import sys
assert sys.version_info[:2] == (3, 11), f"Esperado Python 3.11, encontrado {sys.version}"
import cv2
import numpy
import onnxruntime
import pymupdf
from PIL import Image
from rapidocr_onnxruntime import RapidOCR
print(f"Python {sys.version_info.major}.{sys.version_info.minor}: dependências do leitor de PDF importadas")
PY

  for command_name in pdfinfo pdftohtml pdftoppm tesseract; do
    command -v "$command_name" >/dev/null || { printf 'Comando necessário não instalado: %s\n' "$command_name" >&2; exit 2; }
  done
  tesseract --list-langs 2>/dev/null | grep -qx por || {
    echo 'Idioma português (por) não está disponível no Tesseract.' >&2
    exit 2
  }
}

echo 'Instalando dependências Node e compilando o PlanVision.'
install_system_packages
configure_node
cd "$project_root"
npm ci
npm run build
install_python_environment

if [[ "$production_install" == true ]]; then
  npm prune --omit=dev
fi

printf 'Instalação concluída. Node %s e Python %s prontos; ambiente Python: %s\n' "$node_version" "$python_version" "$python_environment"
