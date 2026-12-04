# LMS backend image. Built on the server by deploy/docker/deploy.sh (production) and
# deploy/staging/deploy.sh (staging); no registry.
# Settings: the app reads LMS_DATABASE_URL (and the rest) from /app/.env, so the compose files
# mount the server's settings file there read-only. Nothing secret is baked into the image.
FROM node:22-bookworm-slim
WORKDIR /app
RUN apt-get update && apt-get install -y --no-install-recommends ca-certificates openssl curl \
  && rm -rf /var/lib/apt/lists/*

# Dependencies first (cached unless package files change). postinstall runs prisma generate.
COPY package.json package-lock.json prisma.config.ts ./
COPY prisma ./prisma
RUN npm ci --no-audit --no-fund

COPY . .
RUN npm run build && mkdir -p uploads storage
ENV NODE_ENV=production HOST=0.0.0.0 PORT=5000
EXPOSE 5000
CMD ["node", "dist/server.js"]
