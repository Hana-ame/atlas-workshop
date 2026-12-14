#!/usr/bin/env sh
# Initialize host bind-mount data directories (zero Docker named volumes, read-only containers).
# Reads *_HOST_*_DIR and *_RUN_UID/*_RUN_GID overrides from .env safely (without sourcing/executing).
set -eu

SCRIPT_DIR="$(cd "$(dirname "$0")" && pwd)"
WORKSHOP_DIR="$(cd "${SCRIPT_DIR}/.." && pwd)"
ENV_FILE="${WORKSHOP_DIR}/.env"

skip=""
usage() {
  cat <<'USAGE'
Usage: init-host-dirs.sh [--skip <groups>]

  --skip <groups>   逗号分隔的组名，跳过我（不建目录、不改属主）。
                    组名：all | atlas | gitgw | s3 | pi | sandbox
                    例：--skip pi,sandbox   （pi-runner 跑在宿主机时）
USAGE
}

while [ $# -gt 0 ]; do
  case "$1" in
    --skip) skip="${2:-}"; shift 2 || true ;;
    --skip=*) skip="${1#*=}"; shift ;;
    -h|--help) usage; exit 0 ;;
    *)
      echo "init-host-dirs: unknown argument '$1'" >&2
      usage >&2
      exit 2
      ;;
  esac
done

# Safe non-executing .env loader (whitelist only *_HOST_*_DIR and *_RUN_UID / *_RUN_GID)
load_dotenv_safe() {
  file="$1"
  [ -f "${file}" ] || return 0
  while IFS= read -r line || [ -n "${line}" ]; do
    line="$(printf '%s' "${line}" | tr -d '\r')"
    # trim leading whitespace
    line="${line#"${line%%[![:space:]]*}"}"
    [ -z "${line}" ] && continue
    case "${line}" in
      \#*) continue ;;
      *=*) ;;
      *) continue ;;
    esac
    key="${line%%=*}"
    key="${key%"${key##*[![:space:]]}"}"
    case "${key}" in
      ATLAS_HOST_DATA_DIR|ATLAS_RUN_UID|ATLAS_RUN_GID|\
      GITGW_HOST_DATA_DIR|GITGW_RUN_UID|GITGW_RUN_GID|\
      S3_HOST_DATA_DIR|S3_RUN_UID|S3_RUN_GID|\
      PI_HOST_DATA_DIR|PI_HOST_WORKSPACES_DIR|PI_RUN_UID|PI_RUN_GID|\
      SANDBOX_HOST_WORKSPACES_DIR|SANDBOX_HOST_TOOL_CACHE_DIR|SANDBOX_HOST_AGENT_HOME_DIR|SANDBOX_RUN_UID|SANDBOX_RUN_GID)
        ;;
      *) continue ;;
    esac
    # Do not overwrite already-exported process environment variables
    eval "is_set=\${${key}+x}"
    [ "${is_set}" = "x" ] && continue

    val="${line#*=}"
    val="${val#"${val%%[![:space:]]*}"}"
    val="${val%"${val##*[![:space:]]}"}"
    case "${val}" in
      \"*\") val="${val#\"}"; val="${val%\"}" ;;
      \'*\') val="${val#\'}"; val="${val%\'}" ;;
    esac
    # Assign safely without expanding command substitutions or variables
    eval "${key}=\${val}"
  done < "${file}"
}

load_dotenv_safe "${ENV_FILE}"

should_skip() {
  group="$1"
  [ -n "${skip}" ] || return 1
  case ",${skip}," in
    *,all,*|*,"${group}",*) return 0 ;;
  esac
  return 1
}

is_uint() {
  case "$1" in
    ''|*[!0-9]*) return 1 ;;
    *) return 0 ;;
  esac
}

validate_target_dir() {
  raw="$1"
  [ -n "${raw}" ] || { echo "ERROR: empty directory path" >&2; return 1; }
  case "${raw}" in
    /*) abs="${raw}" ;;
    *) abs="${WORKSHOP_DIR}/${raw#./}" ;;
  esac
  # Reject path traversal segments
  case "/${abs}/" in
    */../*)
      echo "ERROR: refusing directory with '..' traversal: ${raw}" >&2
      return 1
      ;;
  esac
  # Normalize trailing slashes
  while [ "${abs}" != "/" ] && [ "${abs%/}" != "${abs}" ]; do
    abs="${abs%/}"
  done
  # Never allow root, /etc, /usr, /var, /bin, /home, or $HOME directly
  case "${abs}" in
    /|/bin|/boot|/dev|/etc|/home|/lib|/lib64|/proc|/root|/run|/sbin|/sys|/tmp|/usr|/var)
      echo "ERROR: refusing dangerous system directory: ${abs}" >&2
      return 1
      ;;
  esac
  if [ -n "${HOME:-}" ] && [ "${abs}" = "${HOME%/}" ]; then
    echo "ERROR: refusing HOME root directory: ${abs}" >&2
    return 1
  fi
  # By default, require target directory to stay inside WORKSHOP_DIR unless explicitly opted in
  if [ "${INIT_HOST_DIRS_ALLOW_EXTERNAL:-0}" != "1" ]; then
    case "${abs}" in
      "${WORKSHOP_DIR}"/*) ;;
      *)
        echo "ERROR: refusing directory outside workshop root (${WORKSHOP_DIR}): ${abs} (set INIT_HOST_DIRS_ALLOW_EXTERNAL=1 to override)" >&2
        return 1
        ;;
    esac
  fi
  return 0
}

chown_to() {
  d="$1"
  uid="$2"
  gid="$3"
  if ! is_uint "${uid}" || ! is_uint "${gid}"; then
    echo "ERROR: invalid numeric UID/GID (${uid}:${gid}) for ${d}" >&2
    exit 1
  fi
  if [ "$(id -u)" = "$uid" ]; then
    chown -R -- "$uid:$gid" "$d" 2>/dev/null || true
    return 0
  fi
  if command -v sudo >/dev/null 2>&1; then
    sudo -n chown -R -- "$uid:$gid" "$d" 2>/dev/null \
      || sudo chown -R -- "$uid:$gid" "$d" 2>/dev/null \
      || echo "WARN: 无法把 $d 的属主改为 $uid:$gid，容器可能因 EACCES 起不来" >&2
    return 0
  fi
  echo "WARN: 当前环境没有 sudo，无法把 $d 的属主改为 $uid:$gid" >&2
}

init_dir() {
  group="$1"
  d="$2"
  uid="$3"
  gid="$4"
  if should_skip "${group}"; then
    return 0
  fi
  validate_target_dir "${d}" || exit 1
  mkdir -p -- "${d}"
  chmod 0775 -- "${d}" 2>/dev/null || true
  chown_to "${d}" "${uid}" "${gid}"
}

init_dir atlas "${ATLAS_HOST_DATA_DIR:-./data/atlas}" \
  "${ATLAS_RUN_UID:-1000}" "${ATLAS_RUN_GID:-1000}"
init_dir gitgw "${GITGW_HOST_DATA_DIR:-./data/git-gateway}" \
  "${GITGW_RUN_UID:-1000}" "${GITGW_RUN_GID:-1000}"
init_dir s3 "${S3_HOST_DATA_DIR:-./data/s3}" \
  "${S3_RUN_UID:-1000}" "${S3_RUN_GID:-1000}"
init_dir pi "${PI_HOST_DATA_DIR:-./data/pi-runner}" \
  "${PI_RUN_UID:-1000}" "${PI_RUN_GID:-1000}"
init_dir pi "${PI_HOST_WORKSPACES_DIR:-./data/pi-workspaces}" \
  "${PI_RUN_UID:-1000}" "${PI_RUN_GID:-1000}"
init_dir sandbox "${SANDBOX_HOST_WORKSPACES_DIR:-./data/pi-workspaces}" \
  "${SANDBOX_RUN_UID:-1000}" "${SANDBOX_RUN_GID:-1000}"
init_dir sandbox "${SANDBOX_HOST_TOOL_CACHE_DIR:-./data/pi-tool-cache}" \
  "${SANDBOX_RUN_UID:-1000}" "${SANDBOX_RUN_GID:-1000}"
init_dir sandbox "${SANDBOX_HOST_AGENT_HOME_DIR:-./data/pi-agent-home}" \
  "${SANDBOX_RUN_UID:-1000}" "${SANDBOX_RUN_GID:-1000}"

if [ -n "${skip}" ]; then
  echo "Initialized host data directories cleanly (skipped: ${skip}); skipped groups keep their current owner."
else
  echo "Initialized host data directories cleanly."
fi
