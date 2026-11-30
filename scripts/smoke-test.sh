#!/usr/bin/env bash
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
WORKSHOP_DIR="$(cd "${SCRIPT_DIR}/.." && pwd)"
ENV_FILE="${WORKSHOP_DIR}/.env"

env_get() {
  [ -f "${ENV_FILE}" ] || return 0
  grep -E "^${1}=" "${ENV_FILE}" 2>/dev/null | tail -n1 | cut -d= -f2- \
    | sed -e 's/^"//' -e 's/"$//' -e "s/^'//" -e "s/'$//" || true
}

HOST_PORT_VAL="${HOST_PORT:-$(env_get HOST_PORT)}"
HOST_PORT_VAL="${HOST_PORT_VAL:-8080}"
BASE_URL="${1:-${ATLAS_BASE_URL:-http://127.0.0.1:${HOST_PORT_VAL}}}"
BASE_URL="${BASE_URL%/}"

GIT_OWNER_VAL="${GIT_OWNER:-$(env_get GIT_OWNER)}"
if [ -z "${GIT_OWNER_VAL}" ] && [ -f "${WORKSHOP_DIR}/config/repos.txt" ]; then
  FIRST_RULE=$(grep -E '^[[:space:]]*[^#[:space:]]+/' "${WORKSHOP_DIR}/config/repos.txt" 2>/dev/null | head -n1 | sed 's/^[[:space:]]*//; s/^!//' || true)
  if [ -n "${FIRST_RULE}" ]; then
    GIT_OWNER_VAL="${FIRST_RULE%%/*}"
  fi
fi
GIT_OWNER_VAL="${GIT_OWNER_VAL:-Hana-ame}"

S3_BUCKET_VAL="${S3_BUCKET:-$(env_get S3_BUCKET)}"
S3_BUCKET_VAL="${S3_BUCKET_VAL:-atlas}"
ENABLE_S3_VAL="${ENABLE_S3_STORAGE:-$(env_get ENABLE_S3_STORAGE)}"
ENABLE_S3_VAL="${ENABLE_S3_VAL:-true}"

ATLAS_KEY="${AGENT_API_KEY:-${BLUEPRINT_SAVE_KEY:-$(env_get AGENT_API_KEY)}}"
ATLAS_KEY="${ATLAS_KEY:-$(env_get BLUEPRINT_SAVE_KEY)}"
FN_ADMIN_KEY="${PI_FN_ADMIN_KEY:-${ELYFN_ADMIN_KEY:-${PI_ADMIN_KEY:-$(env_get PI_FN_ADMIN_KEY)}}}"
FN_ADMIN_KEY="${FN_ADMIN_KEY:-$(env_get ELYFN_ADMIN_KEY)}"
FN_ADMIN_KEY="${FN_ADMIN_KEY:-$(env_get PI_ADMIN_KEY)}"
FN_EXEC_KEY="${PI_FN_EXEC_KEY:-${ELYFN_EXEC_KEY:-$(env_get PI_FN_EXEC_KEY)}}"
FN_EXEC_KEY="${FN_EXEC_KEY:-$(env_get ELYFN_EXEC_KEY)}"

EXEC_AUTH_HDR=()
if [ -n "${FN_EXEC_KEY}" ]; then
  EXEC_AUTH_HDR=(-H "Authorization: Bearer ${FN_EXEC_KEY}")
fi

assert_has() {
  local haystack="$1" needle="$2" label="${3:-match}"
  case "${haystack}" in
    *"${needle}"*) ;;
    *) echo "Assertion failed (${label}): missing '${needle}'" >&2; exit 1 ;;
  esac
}

echo "[1/4] Checking Atlas Hybrid Canvas (UI, REST, Agent API, WebSocket)..."
curl -fsS "${BASE_URL}/" | grep -qi "Atlas Hybrid Canvas"
curl -fsS -H "Accept: text/html" "${BASE_URL}/team/design" | grep -qi "Atlas Hybrid Canvas"
curl -fsS "${BASE_URL}/room/team/design" | grep -qi "Atlas Hybrid Canvas"
curl -fsS "${BASE_URL}/api/health" | grep -q '"ok":true'
curl -fsS "${BASE_URL}/api/agent/schema" | grep -q '"inspectEndpoint"'

STATE_JSON=$(curl -fsS -H "X-Agent-Api-Key: ${ATLAS_KEY}" "${BASE_URL}/api/rooms/smoke/agent/state")
echo "  atlas state: ${STATE_JSON}"
REV=$(printf '%s' "${STATE_JSON}" | node -e "const d=JSON.parse(require('fs').readFileSync(0,'utf8')); console.log(d.revision)")

OPS_RES=$(curl -fsS -X POST "${BASE_URL}/api/rooms/smoke/ops" \
  -H "Content-Type: application/json" \
  -H "X-Agent-Api-Key: ${ATLAS_KEY}" \
  -d "{\"actor\":\"smoke-test\",\"expectedRevision\":${REV},\"ops\":[{\"op\":\"create_widget\",\"id\":\"smoke-w1\",\"title\":\"Smoke Node\"}]}")
echo "  atlas ops: ${OPS_RES}"
printf '%s' "${OPS_RES}" | grep -q '"ok":true'

WS_CODE=$(curl -s -o /dev/null -w "%{http_code}" --max-time 2 \
  -H "Connection: Upgrade" \
  -H "Upgrade: websocket" \
  -H "Sec-WebSocket-Version: 13" \
  -H "Sec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==" \
  "${BASE_URL}/ws/smoke?cid=smoke-check" || true)
echo "  atlas ws upgrade HTTP code: ${WS_CODE}"
[ "${WS_CODE}" = "101" ]

echo "[2/4] Checking pi-runner + embedded function engine (/fn/* + /pi/health + fn.* vhost)..."
curl -fsS "${BASE_URL}/pi/health" >/dev/null
curl -fsS "${BASE_URL}/fn/health" >/dev/null
curl -fsS -H "Host: fn.localhost" "${BASE_URL}/" >/dev/null

TMP_JS=$(mktemp /tmp/smoke-square-XXXXXX.js)
TMP_TS=$(mktemp /tmp/smoke-greet-XXXXXX.ts)
trap 'rm -f "${TMP_JS}" "${TMP_TS}"' EXIT

cat >"${TMP_JS}" <<'EOF'
module.exports = {
  main: async (input) => ({ square: Number(input.x) * Number(input.x) }),
  testCases: [{ input: { x: 4 }, expected: { square: 16 } }],
};
EOF

cat >"${TMP_TS}" <<'EOF'
interface GreetInput { name: string; }
export async function main(input: GreetInput): Promise<{ greeting: string }> {
  return { greeting: `hello ${input.name}` };
}
export const testCases = [{ input: { name: 'world' }, expected: { greeting: 'hello world' } }];
EOF

curl -fsS -X PUT \
  -H "Authorization: Bearer ${FN_ADMIN_KEY}" \
  -F "file=@${TMP_JS};filename=square.js" \
  "${BASE_URL}/fn/smoke/square.js" | grep -q "success"

CATALOG_JSON=$(curl -fsS "${EXEC_AUTH_HDR[@]}" "${BASE_URL}/fn/catalog")
echo "  pi-runner fn catalog: ${CATALOG_JSON}"
printf '%s' "${CATALOG_JSON}" | grep -q '"square"'

EXEC_JS=$(curl -fsS -X POST "${EXEC_AUTH_HDR[@]}" -H "Content-Type: application/json" -d '{"x":7}' "${BASE_URL}/fn/smoke/square")
echo "  pi-runner fn js execute: ${EXEC_JS}"
printf '%s' "${EXEC_JS}" | grep -q '"square":49'

curl -fsS -X PUT \
  -H "Authorization: Bearer ${FN_ADMIN_KEY}" \
  -F "file=@${TMP_TS};filename=greet.ts" \
  "${BASE_URL}/fn/smoke/greet.ts" | grep -q "success"

EXEC_TS=$(curl -fsS -X POST "${EXEC_AUTH_HDR[@]}" -H "Content-Type: application/json" -d '{"name":"atlas"}' "${BASE_URL}/fn/smoke/greet")
echo "  pi-runner fn ts execute: ${EXEC_TS}"
printf '%s' "${EXEC_TS}" | grep -q '"greeting":"hello atlas"'

ASYNC_RES=$(curl -fsS -X POST "${EXEC_AUTH_HDR[@]}" -H "Content-Type: application/json" -d '{"x":8}' "${BASE_URL}/fn/smoke/square?async=1")
echo "  pi-runner fn async submit: ${ASYNC_RES}"
printf '%s' "${ASYNC_RES}" | grep -q '"async":true'
JOB_ID=$(printf '%s' "${ASYNC_RES}" | node -e "const d=JSON.parse(require('fs').readFileSync(0,'utf8')); console.log(d.jobId)")
JOB_RES=""
for _ in $(seq 1 20); do
  JOB_BODY=$(curl -fsS "${EXEC_AUTH_HDR[@]}" "${BASE_URL}/fn/jobs/${JOB_ID}")
  if printf '%s' "${JOB_BODY}" | grep -q '"status":"completed"'; then
    JOB_RES="${JOB_BODY}"
    break
  fi
  sleep 0.2
done

echo "  pi-runner fn async poll: ${JOB_RES}"
assert_has "${JOB_RES}" '"square":64' "async poll"
JOBS_JSON=$(curl -fsS -H "Authorization: Bearer ${FN_ADMIN_KEY}" "${BASE_URL}/fn/jobs")
assert_has "${JOBS_JSON}" "${JOB_ID}" "/fn/jobs"

curl -fsS -H "Accept: text/html" "${BASE_URL}/fn/manage" >/dev/null
curl -fsS -H "Accept: text/html" "${BASE_URL}/fn/manage/" >/dev/null
assert_has "$(curl -fsS -H "Authorization: Bearer ${FN_ADMIN_KEY}" "${BASE_URL}/fn/manage/list")" "smoke" "/fn/manage/list"
curl -fsS -X DELETE -H "Authorization: Bearer ${FN_ADMIN_KEY}" "${BASE_URL}/fn/manage/smoke/square" >/dev/null
curl -fsS -X DELETE -H "Authorization: Bearer ${FN_ADMIN_KEY}" "${BASE_URL}/fn/manage/smoke/greet" >/dev/null

echo "[3/4] Checking git-gateway (/${GIT_OWNER_VAL}/* + Host routing) & s3proxy (/${S3_BUCKET_VAL}/)..."
assert_has "$(curl -fsS -H "Host: git.localhost" "${BASE_URL}/")" '"service":"git-gateway"' "git vhost"
assert_has "$(curl -fsS "${BASE_URL}/${GIT_OWNER_VAL}")" "git-gateway" "/${GIT_OWNER_VAL}"
assert_has "$(curl -fsS "${BASE_URL}/${GIT_OWNER_VAL}/health")" '"ok":true' "/${GIT_OWNER_VAL}/health"
assert_has "$(curl -fsS -H "Accept: text/html" "${BASE_URL}/${GIT_OWNER_VAL}/admin")" "git-gateway" "/${GIT_OWNER_VAL}/admin"
assert_has "$(curl -fsS -H "Accept: text/html" "${BASE_URL}/${GIT_OWNER_VAL}/admin/")" "git-gateway" "/${GIT_OWNER_VAL}/admin/"
REPOS_JSON=$(curl -fsS "${BASE_URL}/${GIT_OWNER_VAL}/repos")
echo "  git-gateway repos: ${REPOS_JSON}"
assert_has "${REPOS_JSON}" "\"${GIT_OWNER_VAL}/pi-runner\"" "/${GIT_OWNER_VAL}/repos"
assert_has "$(curl -fsS "${BASE_URL}/${GIT_OWNER_VAL}/pi-runner")" "${GIT_OWNER_VAL}/pi-runner" "repo landing"
assert_has "$(curl -fsS "${BASE_URL}/${GIT_OWNER_VAL}/pi-runner/todo")" "TODO" "repo todo"

if [ "${ENABLE_S3_VAL}" = "true" ] || [ "${ENABLE_S3_VAL}" = "1" ]; then
  S3_CODE=$(curl -sS -o /dev/null -w "%{http_code}" "${BASE_URL}/${S3_BUCKET_VAL}/")
  echo "  s3proxy /${S3_BUCKET_VAL}/ HTTP code: ${S3_CODE}"
  printf '%s' "${S3_CODE}" | grep -qE '^[234]'
fi

echo "[4/4] All services passed deterministic zero-prefix smoke tests via ${BASE_URL}!"
