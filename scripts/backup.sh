#!/usr/bin/env sh
# Lightweight hot backup for Atlas Workshop /data volume (excludes transient .tmp-* files).
# Automatically performs online SQLite `.backup` snapshots for any `tier.db` WAL database found.
# Usage (v1.6.0 Full-Split named volumes):
#   Backup a local directory: DATA_DIR=./data ./scripts/backup.sh ./backups
#   Backup a Docker volume:   docker run --rm -v atlas_data:/data:ro -v "$(pwd)/backups:/backups" -v "$(pwd)/scripts/backup.sh:/backup.sh:ro" alpine:3.21 sh /backup.sh /backups
#   Core 4 volumes:           atlas_data, gitgw_data, s3_data, pi_runner_data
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
SNAP_DIR="$(mktemp -d "${REAL_OUT_DIR}/.sqlite-snap-${STAMP}.XXXXXX")"
cleanup() {
  rm -f "${TMP_ARCHIVE}"
  rm -rf "${SNAP_DIR}"
}
trap cleanup EXIT INT TERM

# Online consistent snapshot for any SQLite WAL database (e.g., state/tier.db or s3/state/tier.db)
HAS_SQLITE_SNAP=0
TIER_DBS="$(find "${REAL_DATA_DIR}" -type f -name 'tier.db' 2>/dev/null || true)"
if [ -n "${TIER_DBS}" ]; then
  if command -v sqlite3 >/dev/null 2>&1; then
    OLD_IFS="${IFS}"
    IFS='
'
    for db_path in ${TIER_DBS}; do
      [ -f "${db_path}" ] || continue
      rel_path="${db_path#${REAL_DATA_DIR}/}"
      # Snapshot is staged with a .snapshot suffix: tar's unanchored --exclude='tier.db'
      # would otherwise also drop the snapshot itself (it matches any basename component),
      # leaving the archive without any database at all. --transform strips the suffix back
      # to the original relative path at pack time.
      snap_target="${SNAP_DIR}/${rel_path}.snapshot"
      mkdir -p "$(dirname "${snap_target}")"
      sqlite3 "${db_path}" ".timeout 5000" ".backup '${snap_target}'"
      HAS_SQLITE_SNAP=1
    done
    IFS="${OLD_IFS}"
  else
    echo "[WARN] tier.db detected under ${REAL_DATA_DIR} but sqlite3 is not installed; falling back to raw file copy (not WAL-safe under concurrent writes)." >&2
  fi
fi

if [ "${HAS_SQLITE_SNAP}" -eq 1 ]; then
  tar -czf "${TMP_ARCHIVE}" --exclude='*.tmp-*' --exclude='.tmp-*' --exclude='tier.db' --exclude='tier.db-wal' --exclude='tier.db-shm' --transform='s/\.snapshot$//' -C "${REAL_DATA_DIR}" . -C "${SNAP_DIR}" .
else
  tar -czf "${TMP_ARCHIVE}" --exclude='*.tmp-*' --exclude='.tmp-*' -C "${REAL_DATA_DIR}" .
fi

mv "${TMP_ARCHIVE}" "${ARCHIVE}"
rm -rf "${SNAP_DIR}"
trap - EXIT INT TERM

echo "Backup created: ${ARCHIVE} ($(du -h "${ARCHIVE}" | cut -f1))"
