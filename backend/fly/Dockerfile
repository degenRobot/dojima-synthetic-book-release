# The whole testnet backend in one image: the read-only API and the keeper lanes, run by
# backend/fly/supervisor.mjs.
# Build from the repository root: docker build -f backend/fly/Dockerfile .
FROM node:22-alpine
WORKDIR /app
COPY package.json package-lock.json ./
COPY packages/risex/package.json packages/risex/
COPY packages/book-sdk/package.json packages/book-sdk/
COPY app/package.json app/
COPY backend/fly/package.json backend/fly/
COPY backend/keeper/package.json backend/keeper/
COPY backend/api/package.json backend/api/
# The API and keepers use the WebSocket JavaScript implementation. Vite-node
# resolves esbuild's platform binary from the lockfile's optional packages.
RUN --mount=type=cache,target=/root/.npm npm ci --ignore-scripts --no-audit --no-fund -w @dojima/keeper -w @dojima/book-api
COPY packages/risex packages/risex
COPY packages/book-sdk packages/book-sdk
COPY backend/keeper backend/keeper
COPY backend/api backend/api
COPY backend/fly backend/fly
# The experiments' address ledger the API indexes from
COPY deploy/testnet.json deploy/testnet.json
RUN mkdir -p /data && chown node:node /data
# A mounted Fly volume hides the image directory and may start owned by root.
RUN apk add --no-cache su-exec
COPY backend/fly/entrypoint.sh /usr/local/bin/fly-entrypoint
ENTRYPOINT ["fly-entrypoint"]
EXPOSE 8080
CMD ["node", "backend/fly/supervisor.mjs"]
