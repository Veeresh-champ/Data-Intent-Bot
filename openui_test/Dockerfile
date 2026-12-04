# Next.js frontend (standalone server). Build from openui_test/:
#   docker build --build-arg BACKEND_URL=http://backend:8000 --build-arg AUTH_URL=http://auth:4000 -t queryable-frontend .
# AUTH_URL is optional: set it when the Better Auth service is used (AUTH_PROVIDER=better_auth).

FROM node:22-bookworm-slim AS deps
WORKDIR /app
COPY package.json package-lock.json ./
RUN npm ci --no-audit --no-fund

FROM node:22-bookworm-slim AS build
WORKDIR /app
# Rewrites are fixed at build time: /api/* is proxied to this URL.
ARG BACKEND_URL=http://backend:8000
ARG AUTH_URL=
ENV BACKEND_URL=${BACKEND_URL} \n    AUTH_URL=${AUTH_URL} \
    NEXT_TELEMETRY_DISABLED=1
COPY --from=deps /app/node_modules ./node_modules
COPY . .
RUN npm run build

FROM node:22-bookworm-slim
WORKDIR /app
ENV NODE_ENV=production \
    NEXT_TELEMETRY_DISABLED=1 \
    PORT=3000 \
    HOSTNAME=0.0.0.0
COPY --from=build --chown=node:node /app/.next/standalone ./
COPY --from=build --chown=node:node /app/.next/static ./.next/static
COPY --from=build --chown=node:node /app/public ./public
USER node
EXPOSE 3000
CMD ["node", "server.js"]
