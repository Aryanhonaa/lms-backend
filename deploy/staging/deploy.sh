#!/bin/sh
# Deploy the LMS backend staging stack from the release this script lives in.
#   CI:     .github/workflows/staging.yml runs deploy/ci-upload.sh staging, which runs this.
#   Manual: on staging-1, deploy/staging/deploy.sh <sha>
# Settings: ~/secrets/lms-staging/backend.env (POSTGRES_PASSWORD, LMS_DATABASE_URL, JWT_SECRET,
# CORS_ORIGIN, R2_*, ...), never in git. The Compose project name is fixed, so the database survives.
set -eu

SHA="${1:-unknown}"
cd "$(dirname "$0")"
STAGING_ENV_FILE="${STAGING_ENV_FILE:-$HOME/secrets/lms-staging/backend.env}"
[ -f "$STAGING_ENV_FILE" ] || { echo "Missing $STAGING_ENV_FILE" >&2; exit 1; }
export STAGING_ENV_FILE
grep -E '^POSTGRES_PASSWORD=' "$STAGING_ENV_FILE" > .env
docker network inspect lms-staging >/dev/null 2>&1 || docker network create lms-staging >/dev/null

echo "Deploying lms backend staging @ $SHA"
nice -n 10 docker compose build backend
docker compose up -d --wait postgres
docker compose --profile jobs run --rm migrate
docker compose up -d --no-build --wait --wait-timeout 300 backend

docker image prune -f >/dev/null
docker builder prune -f --keep-storage 3gb >/dev/null
for d in $(ls -1dt "$HOME"/lms-backend-staging/releases/*/ 2>/dev/null | tail -n +6); do rm -rf "$d"; done
echo "LMS backend staging deploy OK"
