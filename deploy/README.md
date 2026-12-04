# Releasing the LMS backend

The LMS runs on DigitalOcean (Bangalore) as Docker containers, the same way as wfm, quality and
leadflow. It is two repos deployed separately: this one (backend) and lms-frontend. On each server they
share a Docker network (`lms` in production, `lms-staging` in staging), where the frontend
proxies `/api/v1` and `/uploads` to the backend as `http://backend:5000`. Nothing is open to the
internet: the site goes through a Cloudflare Tunnel to the frontend, and GitHub reaches the
servers over Tailscale (SSH only).

| Branch | Workflow | Server | Site |
|---|---|---|---|
| `release/staging` | `.github/workflows/staging.yml` | `staging-1` (Tailscale `do-staging-1`) | https://lms-staging.salesradar.live |
| `release/prod` | `.github/workflows/release-prod.yml` | `prod-1` (Tailscale `do-prod-1`) | https://lms.salesradar.live |

```bash
git push origin main:release/staging   # deploy staging
git push origin main:release/prod      # deploy production
```

Each job runs on a GitHub-hosted runner, joins Tailscale as `tag:ci`, uploads the tracked source
(`deploy/ci-upload.sh <prod|staging>`) and runs the deploy script on the server, which builds the
image there, starts it, health-checks it and (production) rolls back to the previous image if the
check fails.

## Backend layout

Production (`prod-1`):

```
~/lms/shared/backend.env       settings, never in git; mounted as /app/.env (the app reads
                               LMS_DATABASE_URL from that file, not from the environment)
~/lms/shared/pg-ca.crt         CA of the managed Postgres (doctl databases get-ca)
~/lms/shared/tag-backend       image tag of the last healthy deploy (rollback)
~/lms-backend/releases/<sha>/  uploaded source, newest 5 kept
```

- Postgres: DigitalOcean managed `pg-prod`, database `lms`. Prisma 6 TLS:
  `?sslmode=require&sslaccept=strict&sslcert=/etc/lms/pg-ca.crt`.
  `prisma migrate deploy` runs before every production deploy.
- Files: Cloudflare R2 (`STORAGE_PROVIDER=r2`).

Staging (`staging-1`): own Postgres container (no production data); settings in
`~/secrets/lms-staging/backend.env`.

**R2 bucket CORS:** on every start the backend *replaces* the bucket's CORS rules with its
`CORS_ORIGIN` (`ensureR2BucketCors`). Staging currently shares the production bucket, so both
environments list both sites in `CORS_ORIGIN`:
`https://lms.salesradar.live,https://lms-staging.salesradar.live`. Any other deployment that
uses the same bucket must do the same, or browser uploads on the others break.
