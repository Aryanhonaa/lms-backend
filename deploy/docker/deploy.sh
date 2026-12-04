#!/usr/bin/env bash
# Runs ON THE SERVER from inside an uploaded release: ~/lms-backend/releases/<sha>/deploy/docker/deploy.sh
#
#   deploy.sh <sha>
#
# Builds the new image (the running container keeps serving meanwhile), applies Prisma
# migrations, starts it, health-checks it, and puts the previous image back if the check fails.
# Migrations are not rolled back, so keep them backwards compatible.
#
# Layout:
#   ~/lms/shared/backend.env      settings (mounted as /app/.env), never in git
#   ~/lms/shared/pg-ca.crt        CA of the managed Postgres
#   ~/lms/shared/tag-backend      image tag of the last healthy deploy
#   ~/lms-backend/releases/<sha>/ uploaded source (build context), newest 5 kept
set -euo pipefail

SHA="${1:?usage: deploy.sh <sha>}"
LMS_HOME="${LMS_HOME:-$HOME/lms}"
HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
export LMS_HOME BACKEND_PORT="${BACKEND_PORT:-5000}"
HEALTH_TIMEOUT="${HEALTH_TIMEOUT:-120}"
TAG="$(printf '%s' "$SHA" | tr -c 'A-Za-z0-9_.-' '-' | cut -c1-40)"
export TAG
compose() { docker compose -f "$HERE/docker-compose.yml" "$@"; }

for f in backend.env pg-ca.crt; do
  [ -f "$LMS_HOME/shared/$f" ] || { echo "Missing $LMS_HOME/shared/$f" >&2; exit 1; }
done
docker network inspect lms >/dev/null 2>&1 || docker network create lms >/dev/null

echo "==> build backend (tag $TAG)"
compose build backend
echo "==> prisma migrate deploy"
compose --profile migrate run --rm --no-deps migrate

PREV="$(cat "$LMS_HOME/shared/tag-backend" 2>/dev/null || true)"
rollback() {
  echo "!! health check failed, rolling back" >&2
  compose logs --tail=60 backend >&2 || true
  if [ -n "$PREV" ]; then TAG="$PREV" compose up -d --no-build backend || true; fi
  exit 1
}
compose up -d --no-build backend || rollback

url="http://127.0.0.1:$BACKEND_PORT/api/v1/health"; ok=0
for _ in $(seq 1 $((HEALTH_TIMEOUT / 3))); do
  if curl -fsS -o /dev/null "$url" 2>/dev/null; then ok=1; break; fi
  sleep 3
done
[ "$ok" = 1 ] || rollback
echo "healthy: backend ($url)"
echo "$TAG" > "$LMS_HOME/shared/tag-backend"

docker images lms-backend --format '{{.Tag}}' | tail -n +6 | while read -r t; do
  case "$t" in "$TAG"|"$PREV") ;; *) docker rmi "lms-backend:$t" >/dev/null 2>&1 || true ;; esac
done
docker builder prune -f --filter until=168h >/dev/null 2>&1 || true
for d in $(ls -1dt "$HOME"/lms-backend/releases/*/ 2>/dev/null | tail -n +6); do rm -rf "$d"; done
echo "Deployed lms backend @ $SHA"
