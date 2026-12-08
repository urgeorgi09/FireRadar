FROM node:22-alpine AS build

WORKDIR /workspace

ARG VITE_TURNSTILE_SITE_KEY
ENV VITE_TURNSTILE_SITE_KEY=$VITE_TURNSTILE_SITE_KEY

RUN corepack enable

COPY package.json pnpm-lock.yaml pnpm-workspace.yaml tsconfig.base.json ./
COPY apps/api/package.json ./apps/api/package.json
COPY apps/web/package.json ./apps/web/package.json
COPY packages/shared ./packages/shared

RUN pnpm install --frozen-lockfile --filter @fireradar/web...

COPY apps/web ./apps/web

RUN pnpm --filter @fireradar/shared build \
    && pnpm --filter @fireradar/web build

FROM nginx:alpine
COPY --from=build /workspace/apps/web/dist /usr/share/nginx/html
COPY apps/web/nginx.conf /etc/nginx/conf.d/default.conf
