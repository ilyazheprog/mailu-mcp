FROM node:26-trixie-slim AS build
WORKDIR /app
COPY package.json package-lock.json tsconfig.json ./
RUN npm ci --ignore-scripts --no-audit --no-fund
COPY src ./src
COPY test ./test
RUN npm run build && npm prune --omit=dev --ignore-scripts --no-audit --no-fund

FROM node:26-trixie-slim AS runtime
LABEL io.modelcontextprotocol.server.name="io.github.ilyazheprog/mailu-mcp" \
    org.opencontainers.image.source="https://github.com/ilyazheprog/mailu-mcp" \
    org.opencontainers.image.licenses="MIT"
RUN apt-get update && apt-get install -y --no-install-recommends python3 ca-certificates \
    && rm -rf /var/lib/apt/lists/*
WORKDIR /app
COPY --from=build /app/node_modules ./node_modules
COPY --from=build /app/dist/src ./dist/src
COPY package.json ./
COPY migrations ./migrations
COPY python ./python
RUN mkdir -p /data /attachments && chown node:node /data /attachments
USER node
ENV STORAGE_BACKEND=encrypted_file \
    STATE_FILE=/data/mailu.vault \
    STATE_KEY_FILE=/run/secrets/vault_key \
    MAILU_VAULT_FILE=/data/mailu.vault \
    MAILU_VAULT_KEY_FILE=/run/secrets/vault_key \
    ATTACHMENTS_DIR=/attachments
ENTRYPOINT ["node", "dist/src/main.js"]
