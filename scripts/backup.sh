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
ARCHIVE="${OUT_DIR}/atlas-workshop-data-${STAMP}.tar.gz"

if [ ! -d "${DATA_DIR}" ]; then
  echo "[ERROR] DATA_DIR not found: ${DATA_DIR}" >&2
  exit 1
fi

mkdir -p "${OUT_DIR}"

tar -czf "${ARCHIVE}" \
  --exclude='*.tmp-*' \
  --exclude='.tmp-*' \
  -C "${DATA_DIR}" .

echo "Backup created: ${ARCHIVE} ($(du -h "${ARCHIVE}" | cut -f1))"
