FROM node:24-slim AS build

ENV PNPM_HOME=/pnpm
ENV COREPACK_HOME=/corepack
ENV PATH=$PNPM_HOME:$PATH

RUN corepack enable
WORKDIR /app

COPY . .
RUN corepack install
RUN pnpm install --frozen-lockfile
RUN pnpm --filter server build

FROM node:24-slim

ENV NODE_ENV=production
ENV PNPM_HOME=/pnpm
ENV COREPACK_HOME=/corepack
ENV PATH=$PNPM_HOME:$PATH
ENV COREPACK_ENABLE_NETWORK=0
ENV COREPACK_ENABLE_DOWNLOAD_PROMPT=0

RUN corepack enable
WORKDIR /app

COPY --from=build /corepack /corepack
COPY --from=build /app /app

EXPOSE 3000

CMD ["sh", "-c", "pnpm --filter @clankeroverflow/db db:migrate && node apps/server/dist/node.mjs"]
