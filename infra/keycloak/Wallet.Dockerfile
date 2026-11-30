ARG NODE_IMAGE=node:24.22.3-bookworm-slim@sha256:873f586f3794f52281bd039bf02c048a0be08fde619338f9941bad1eb6b34530
FROM ${NODE_IMAGE} AS base
FROM base AS build
WORKDIR /app
COPY package.json package-lock.json ./
COPY services/admin-web/package.json services/admin-web/package.json
RUN npm ci
COPY packages/keycloak packages/keycloak
COPY services/wallet-identity services/wallet-identity
RUN npm run identity:wallet:build

FROM base
WORKDIR /app
ENV NODE_ENV=production
COPY package.json ./
COPY --from=build /app/dist/wallet-identity dist/wallet-identity
USER 1000:1000
CMD ["node", "dist/wallet-identity/main.js"]
