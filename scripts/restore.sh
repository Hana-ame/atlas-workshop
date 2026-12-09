#!/usr/bin/env sh
# Safe restore script for Atlas Workshop backup archives produced by scripts/backup.sh.
# Supports --dry-run, refuses non-empty target directories unless --force is given,
# verifies tar integrity, rejects unsafe symlinks/hardlinks/special files before extraction,
# cleans stale SQLite WAL/SHM sidecars if a fresh tier.db snapshot is restored,
# extracts with --no-same-owner when supported, and prints optional UID/GID alignment commands.
#
# Usage:
#   ./scripts/restore.sh <archive.tar.gz> <target_dir> [--dry-run] [--force]
# Example (drill into an empty host directory):
#   ./scripts/restore.sh ./backups/atlas-data-20261208-000000.tar.gz /tmp/restore-drill --dry-run
#   ./scripts/restore.sh ./backups/atlas-data-20261208-000000.tar.gz /tmp/restore-drill
set -eu

ARCHIVE="${1:-}"
TARGET_DIR="${2:-}"
DRY_RUN=0
FORCE=0

if [ -z "${ARCHIVE}" ] || [ -z "${TARGET_DIR}" ]; then
  echo "Usage: $0 <archive.tar.gz> <target_dir> [--dry-run] [--force]" >&2
  exit 2
fi
shift 2 || true

while [ "$#" -gt 0 ]; do
  case "$1" in
    --dry-run) DRY_RUN=1 ;;
    --force) FORCE=1 ;;
    *) echo "[ERROR] Unknown option: $1" >&2; exit 2 ;;
  esac
  shift
done

if [ ! -f "${ARCHIVE}" ]; then
  echo "[ERROR] Archive not found: ${ARCHIVE}" >&2
  exit 1
fi

# 1. Verify archive integrity & reject path traversal, hardlinks, special files, and escaping symlinks
LIST_OUT="$(tar -tzf "${ARCHIVE}")"
if printf '%s\n' "${LIST_OUT}" | grep -Eq '(^/|^\.\./|/\.\./|/\.\.$)'; then
  echo "[ERROR] Archive contains unsafe absolute or traversal path; aborting." >&2
  exit 1
fi

VERBOSE_OUT="$(tar -tvzf "${ARCHIVE}")"
if ! printf '%s\n' "${VERBOSE_OUT}" | awk '
  NF == 0 { next }
  {
    type = substr($0, 1, 1)
    if (type != "-" && type != "d" && type != "l") {
      printf("[ERROR] Archive contains disallowed entry type (%s): %s\n", type, $0) > "/dev/stderr"
      exit 1
    }
    if (type == "l") {
      arrow = index($0, " -> ")
      if (arrow == 0) {
        printf("[ERROR] Archive contains malformed symlink entry: %s\n", $0) > "/dev/stderr"
        exit 1
      }
      target = substr($0, arrow + 4)
      if (target == "" || substr(target, 1, 1) == "/") {
        printf("[ERROR] Archive contains absolute or empty symlink target: %s\n", $0) > "/dev/stderr"
        exit 1
      }
      left = substr($0, 1, arrow - 1)
      # Strip standard 5 metadata fields: mode owner/group size date time
      sub(/^[^ ]+ +[^ ]+ +[^ ]+ +[^ ]+ +[^ ]+ +/, "", left)
      # Compute directory depth of symlink parent within target root
      depth = 0
      n = split(left, parts, "/")
      for (i = 1; i < n; i++) {
        seg = parts[i]
        if (seg == "" || seg == ".") continue
        if (seg == "..") {
          printf("[ERROR] Archive contains traversal symlink path: %s\n", $0) > "/dev/stderr"
          exit 1
        }
        depth++
      }
      m = split(target, tparts, "/")
      for (i = 1; i <= m; i++) {
        seg = tparts[i]
        if (seg == "" || seg == ".") continue
        if (seg == "..") {
          depth--
          if (depth < 0) {
            printf("[ERROR] Archive contains escaping symlink target: %s\n", $0) > "/dev/stderr"
            exit 1
          }
        } else {
          depth++
        }
      }
    }
  }
'; then
  exit 1
fi

FILE_COUNT="$(printf '%s\n' "${LIST_OUT}" | grep -c . || true)"
echo "[restore] verified archive: ${ARCHIVE} (${FILE_COUNT} entries)"

if [ "${DRY_RUN}" -eq 1 ]; then
  echo "[restore] --dry-run: would extract into ${TARGET_DIR}"
  printf '%s\n' "${LIST_OUT}" | head -n 20
  exit 0
fi

# 2. Refuse non-empty target unless --force is explicitly passed
if [ -d "${TARGET_DIR}" ] && [ -n "$(ls -A "${TARGET_DIR}" 2>/dev/null)" ] && [ "${FORCE}" -ne 1 ]; then
  echo "[ERROR] Target directory is not empty: ${TARGET_DIR} (pass --force to overwrite)" >&2
  exit 1
fi

mkdir -p "${TARGET_DIR}"

# 3. Clean stale SQLite WAL/SHM sidecars if archive contains a fresh tier.db snapshot
if printf '%s\n' "${LIST_OUT}" | grep -Eq '(^|/)tier\.db$'; then
  find "${TARGET_DIR}" -maxdepth 3 \( -name 'tier.db-wal' -o -name 'tier.db-shm' \) -exec rm -f {} + 2>/dev/null || true
fi

# 4. Extract archive without preserving archive UID/GID when tar supports --no-same-owner
TAR_EXTRACT_FLAGS=""
if tar --help 2>&1 | grep -q -- '--no-same-owner'; then
  TAR_EXTRACT_FLAGS="--no-same-owner"
fi
# shellcheck disable=SC2086
tar ${TAR_EXTRACT_FLAGS} -xzf "${ARCHIVE}" -C "${TARGET_DIR}"
echo "[restore] OK: extracted ${FILE_COUNT} entries into ${TARGET_DIR}"

# 5. Remind operator about host bind-mount UID/GID alignment when running stateful containers
if [ -n "${RESTORE_UID:-}" ] && [ -n "${RESTORE_GID:-}" ]; then
  chown -R "${RESTORE_UID}:${RESTORE_GID}" "${TARGET_DIR}"
  echo "[restore] applied ownership ${RESTORE_UID}:${RESTORE_GID} on ${TARGET_DIR}"
else
  echo "[restore] note: if restoring into a container bind-mount, align ownership with your *_RUN_UID:*_RUN_GID (e.g. chown -R 1000:1000 ${TARGET_DIR})."
fi
