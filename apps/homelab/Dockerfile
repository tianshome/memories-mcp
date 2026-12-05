FROM node:22-bookworm-slim AS builder

WORKDIR /app

COPY package.json tsconfig.base.json ./
COPY packages/shared/package.json packages/shared/tsconfig.json ./packages/shared/
COPY apps/homelab/package.json apps/homelab/tsconfig.json ./apps/homelab/

RUN npm install --no-audit --no-fund --legacy-peer-deps

COPY packages/shared/src ./packages/shared/src
COPY apps/homelab/src ./apps/homelab/src

RUN npm run build --workspace=@memory/shared && npm run build --workspace=@memory/homelab

FROM node:22-bookworm-slim AS runner

WORKDIR /app
ENV NODE_ENV=production

COPY package.json ./
COPY packages/shared/package.json ./packages/shared/package.json
COPY apps/homelab/package.json ./apps/homelab/package.json

RUN npm install --omit=dev --no-audit --no-fund --legacy-peer-deps

COPY --from=builder /app/packages/shared/dist ./packages/shared/dist
COPY --from=builder /app/apps/homelab/dist ./apps/homelab/dist

RUN mkdir -p /data/sqlite

EXPOSE 8790

CMD ["node", "apps/homelab/dist/server.js"]
