#!/bin/sh
set -eu

# Non-destructive boot-time seeding of default elyfn functions into ELYFN_BASE_DIR.
# Never overwrites user-modified functions already deployed via /manage or PUT.

SRC_DIR="${1:-/app/defaults/elyfn-functions}"
DST_DIR="${2:-${ELYFN_BASE_DIR:-/data/elyfn}}"

if [ ! -d "${SRC_DIR}" ]; then
  exit 0
fi

mkdir -p "${DST_DIR}"

for folder_path in "${SRC_DIR}"/*; do
  [ -d "${folder_path}" ] || continue
  folder="$(basename "${folder_path}")"
  mkdir -p "${DST_DIR}/${folder}"
  for file_path in "${folder_path}"/*.js; do
    [ -f "${file_path}" ] || continue
    fname="$(basename "${file_path}")"
    target="${DST_DIR}/${folder}/${fname}"
    if [ ! -f "${target}" ]; then
      cp "${file_path}" "${target}"
      echo "[seed-elyfn] seeded default function: ${folder}/${fname}" >&2
    fi
  done
done
