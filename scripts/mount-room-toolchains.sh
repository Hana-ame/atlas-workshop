#!/usr/bin/env bash
# scripts/mount-room-toolchains.sh — Per-room read-only language toolchain mounter (0 overlay2 layer overhead).
#
# Supports two mount modes:
#   --mode image   Docker 28+ OCI Image Volume (--mount type=image,source=...,destination=/opt/...,readonly)
#   --mode volume  Universal Named Volume (-v toolchain_<lang>:/opt/<lang>:ro), auto-seeded on first use
#
# Usage:
#   ./scripts/mount-room-toolchains.sh --room my-room --langs py,node,go --mode image --dry-run
#   ./scripts/mount-room-toolchains.sh --room my-room --langs py,go --mode volume --dry-run
set -euo pipefail

ROOM=""
LANGS=""
MODE="volume"
DRY_RUN=0

while [ $# -gt 0 ]; do
  case "$1" in
    --room) ROOM="${2:-}"; shift 2 ;;
    --langs) LANGS="${2:-}"; shift 2 ;;
    --mode) MODE="${2:-volume}"; shift 2 ;;
    --dry-run) DRY_RUN=1; shift ;;
    -h|--help)
      sed -n '2,10p' "$0"
      exit 0
      ;;
    *) echo "[ERROR] Unknown argument: $1" >&2; exit 2 ;;
  esac
done

if [ -z "$ROOM" ] || [ -z "$LANGS" ]; then
  echo "[ERROR] --room and --langs (comma-separated: py,node,go) are required." >&2
  exit 2
fi
if [ "$MODE" != "volume" ] && [ "$MODE" != "image" ]; then
  echo "[ERROR] --mode must be 'volume' or 'image' (got: $MODE)." >&2
  exit 2
fi

MOUNT_ARGS=()
PATH_PREFIX=""

IFS=',' read -r -a LANG_ARR <<< "$LANGS"
for raw_lang in "${LANG_ARR[@]}"; do
  lang="$(printf '%s' "$raw_lang" | tr -d '[:space:]' | tr '[:upper:]' '[:lower:]')"
  [ -n "$lang" ] || continue
  case "$lang" in
    py|python|py312)
      img="atlas-toolchain-py312:latest"
      vol="toolchain_py312"
      dst="/opt/py"
      ;;
    node|js|ts|node22)
      img="atlas-toolchain-node22:latest"
      vol="toolchain_node22"
      dst="/opt/node"
      ;;
    go|golang|go126)
      img="atlas-toolchain-go126:latest"
      vol="toolchain_go126"
      dst="/opt/go"
      ;;
    *)
      echo "[ERROR] Unsupported toolchain: $lang (supported: py, node, go)" >&2
      exit 2
      ;;
  esac

  if [ "$MODE" = "image" ]; then
    MOUNT_ARGS+=(--mount "type=image,source=${img},destination=${dst},readonly")
  else
    if [ "$DRY_RUN" = "0" ]; then
      docker volume inspect "$vol" >/dev/null 2>&1 || {
        docker volume create "$vol" >/dev/null
        docker run --rm -v "${vol}:${dst}" "$img" sh -c "true"
      }
    fi
    MOUNT_ARGS+=(-v "${vol}:${dst}:ro")
  fi
  PATH_PREFIX="${PATH_PREFIX:+${PATH_PREFIX}:}${dst}/bin"
done

FINAL_PATH="${PATH_PREFIX}:/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin"
echo "ROOM=${ROOM}"
echo "MODE=${MODE}"
echo "PATH=${FINAL_PATH}"
printf 'DOCKER_FLAGS='
printf '%q ' "${MOUNT_ARGS[@]}" -e "PATH=${FINAL_PATH}"
echo
