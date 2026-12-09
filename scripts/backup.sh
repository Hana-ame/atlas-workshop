#!/usr/bin/env sh
# Lightweight hot backup for Atlas Workshop /data volume (excludes transient .tmp-* files).
# Automatically performs online SQLite `.backup` snapshots for any `tier.db` WAL database found.
# Usage (explicit host *_HOST_*_DIR bind-mounts, zero Docker named volumes):
#   Backup a local host bind-mount directory directly:
#     DATA_DIR="${ATLAS_HOST_DATA_DIR:-./data/atlas}" ./scripts/backup.sh ./backups
#   Backup s3proxy host directory with SQLite WAL online snapshot (mount rw so sqlite3 .backup can mmap -shm safely):
#     docker run --rm -v "${S3_HOST_DATA_DIR:-$(pwd)/data/s3}:/data" -v "$(pwd)/backups:/backups" -v "$(pwd)/scripts/backup.sh:/backup.sh:ro" alpine:3.21 sh -c "apk add --no-cache sqlite >/dev/null && sh /backup.sh /backups"
#   Core 4 host bind-mount dirs: ATLAS_HOST_DATA_DIR, GITGW_HOST_DATA_DIR, S3_HOST_DATA_DIR, PI_HOST_DATA_DIR
#   Restore counterpart:         ./scripts/restore.sh <archive.tar.gz> <target_dir> [--dry-run]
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
LIST_FILE="${SNAP_DIR}/.tar-files.list"
STAGE_DIR=""
STAGE_IN_DATA=0
cleanup() {
  rm -f "${TMP_ARCHIVE}"
  rm -rf "${SNAP_DIR}"
  # 中断时也要清掉落在数据卷里的 staging 目录，否则下次备份会把它当数据打进包
  if [ -n "${STAGE_DIR}" ] && [ "${STAGE_IN_DATA}" -eq 1 ]; then
    rm -rf "${STAGE_DIR}"
  fi
}
trap cleanup EXIT INT TERM

# Online consistent snapshot for any SQLite WAL database (e.g., state/tier.db or s3/state/tier.db)
HAS_SQLITE_SNAP=0
TIER_DBS="$(find "${REAL_DATA_DIR}" \( -type d -name '.atlas-stage-*' -prune \) -o \( -type f -name 'tier.db' -print \) 2>/dev/null || true)"
if [ -n "${TIER_DBS}" ]; then
  if command -v sqlite3 >/dev/null 2>&1; then
    OLD_IFS="${IFS}"
    IFS='
'
    for db_path in ${TIER_DBS}; do
      [ -f "${db_path}" ] || continue
      rel_path="${db_path#${REAL_DATA_DIR}/}"
      snap_target="${SNAP_DIR}/snap/${rel_path}"
      mkdir -p "$(dirname "${snap_target}")"
      escaped_target="$(printf '%s' "${snap_target}" | sed "s/'/''/g")"
      sqlite3 "${db_path}" ".timeout 5000" ".backup '${escaped_target}'"
      HAS_SQLITE_SNAP=1
    done
    IFS="${OLD_IFS}"
  else
    echo "[WARN] tier.db detected under ${REAL_DATA_DIR} but sqlite3 is not installed; falling back to raw file copy (not WAL-safe under concurrent writes)." >&2
  fi
fi

if [ "${HAS_SQLITE_SNAP}" -eq 1 ]; then
  # Portable across GNU tar, BSD tar and BusyBox tar — no GNU-only --transform,
  # and no "-T list" combined with two -C roots: BusyBox tar resolves the -T
  # entries against the LAST -C, so the archive silently loses every non-DB file
  # (caught by the alpine:3.21 job in CI, which packs a WAL db plus a text file).
  #
  # Instead materialise the final layout in a staging root, then pack that single
  # root: non-DB files are hardlinked (zero-copy when staging sits on the same
  # filesystem) and fall back to cp -p across devices; each tier.db is replaced
  # by its clean .backup snapshot at the same relative path.
  (
    cd "${REAL_DATA_DIR}"
    find . -mindepth 1 \( -type d -name '.atlas-stage-*' -prune \) -o \( \( -type f -o -type l \) ! -name '*.tmp-*' ! -name '.tmp-*' ! -name 'tier.db' ! -name 'tier.db-wal' ! -name 'tier.db-shm' -print \) | sed 's|^\./||'
  ) > "${LIST_FILE}"

  if mkdir -p "${REAL_DATA_DIR}/.atlas-stage-${STAMP}.$$" 2>/dev/null; then
    STAGE_DIR="${REAL_DATA_DIR}/.atlas-stage-${STAMP}.$$"
    STAGE_IN_DATA=1
  else
    STAGE_DIR="${SNAP_DIR}/stage"
    mkdir -p "${STAGE_DIR}"
    STAGE_IN_DATA=0
  fi

  while IFS= read -r rel_path; do
    [ -n "${rel_path}" ] || continue
    src="${REAL_DATA_DIR}/${rel_path}"
    [ -e "${src}" ] || [ -L "${src}" ] || continue
    dst="${STAGE_DIR}/${rel_path}"
    mkdir -p "$(dirname "${dst}")"
    if [ -L "${src}" ]; then
      cp -P -p "${src}" "${dst}" 2>/dev/null || {
        [ ! -L "${src}" ] && continue
        cp -P "${src}" "${dst}"
      }
    else
      ln "${src}" "${dst}" 2>/dev/null || cp -p "${src}" "${dst}" 2>/dev/null || {
        [ ! -e "${src}" ] && continue
        echo "[ERROR] failed to stage file: ${rel_path}" >&2
        exit 1
      }
    fi
  done < "${LIST_FILE}"

  OLD_IFS="${IFS}"
  IFS='
'
  for db_path in ${TIER_DBS}; do
    [ -f "${db_path}" ] || continue
    rel_path="${db_path#${REAL_DATA_DIR}/}"
    dst="${STAGE_DIR}/${rel_path}"
    mkdir -p "$(dirname "${dst}")"
    rm -f "${dst}"
    cp -p "${SNAP_DIR}/snap/${rel_path}" "${dst}"
  done
  IFS="${OLD_IFS}"

  tar -czf "${TMP_ARCHIVE}" -C "${STAGE_DIR}" .
  if [ "${STAGE_IN_DATA}" -eq 1 ]; then
    rm -rf "${STAGE_DIR}"
  fi
else
  tar -czf "${TMP_ARCHIVE}" --exclude='*.tmp-*' --exclude='.tmp-*' --exclude='.atlas-stage-*' -C "${REAL_DATA_DIR}" .
fi

mv "${TMP_ARCHIVE}" "${ARCHIVE}"
rm -rf "${SNAP_DIR}"
trap - EXIT INT TERM

echo "Backup created: ${ARCHIVE} ($(du -h "${ARCHIVE}" | cut -f1))"
