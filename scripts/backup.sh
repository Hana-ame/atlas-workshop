#!/usr/bin/env sh
# Lightweight hot backup for Atlas Workshop /data volume (excludes transient .tmp-* files).
# Usage:
#   Inside container: /usr/local/bin/backup.sh [/backup/dir]
#   From host:        docker exec atlas-workshop /usr/local/bin/backup.sh /tmp && docker cp ...
#   Or host volume:   DATA_DIR=./data ./scripts/backup.sh ./backups
set -eu

DATA_DIR="${DATA_DIR:-/data}"
OUT_DIR="${1:-./backups}"
STAMP="$(date -u +%Y%m%d-%H%M%S)"

if [ ! -d "${DATA_DIR}" ]; then
  echo "[ERROR] DATA_DIR not found: ${DATA_DIR}" >&2
  exit 1
fi

mkdir -p "${OUT_DIR}"

# Prevent self-recursion when OUT_DIR is inside DATA_DIR
REAL_DATA_DIR="$(cd "${DATA_DIR}" && pwd -P)"
REAL_OUT_DIR="$(cd "${OUT_DIR}" && pwd -P)"
case "${REAL_OUT_DIR}" in
  "${REAL_DATA_DIR}"|"${REAL_DATA_DIR}"/*)
    echo "[ERROR] OUT_DIR (${REAL_OUT_DIR}) must not be inside DATA_DIR (${REAL_DATA_DIR}) to avoid archive self-recursion." >&2
    exit 1
    ;;
esac

ARCHIVE="${REAL_OUT_DIR}/atlas-workshop-data-${STAMP}.tar.gz"
TMP_ARCHIVE="${ARCHIVE}.tmp.$$"
trap 'rm -f "${TMP_ARCHIVE}"' EXIT INT TERM

tar -czf "${TMP_ARCHIVE}" \
  --exclude='*.tmp-*' \
  --exclude='.tmp-*' \
  -C "${REAL_DATA_DIR}" .

mv "${TMP_ARCHIVE}" "${ARCHIVE}"
trap - EXIT INT TERM

echo "Backup created: ${ARCHIVE} ($(du -h "${ARCHIVE}" | cut -f1))"
