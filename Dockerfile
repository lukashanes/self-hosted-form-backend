FROM node:24-bookworm-slim AS sestaveni
WORKDIR /app
COPY package.json package-lock.json ./
RUN npm ci --ignore-scripts --no-audit --no-fund
COPY src/ src/
COPY nastroje/ nastroje/
RUN node_modules/.bin/esbuild src/beh/spust.ts --bundle --platform=node --format=esm --external:pg --outfile=server.mjs \
     --define:VERZE_BRANY="$(node -p 'JSON.stringify(require("./package.json").version)')" \
 && node_modules/.bin/esbuild nastroje/aktualizace-cli.ts nastroje/spoustec.ts --bundle --platform=node --format=esm \
      --packages=external --outdir=. --out-extension:.js=.mjs \
 && npm prune --omit=dev --ignore-scripts --no-audit --no-fund

FROM postgres:17-bookworm AS zaloha
WORKDIR /app
COPY --from=sestaveni /usr/local/bin/node /usr/local/bin/node
COPY --from=sestaveni /app/node_modules/ node_modules/
COPY --from=sestaveni /app/server.mjs ./
USER 1000:1000
ENTRYPOINT ["node", "server.mjs", "zaloha"]

FROM zaloha AS aktualizator
USER root
RUN mkdir /app/verze /app/.aktualizace && chown 1000:1000 /app/verze /app/.aktualizace
COPY --from=sestaveni /app/aktualizace-cli.mjs ./
COPY --from=sestaveni /app/server.mjs obraz/
COPY migrations-postgres/ obraz/migrations-postgres/
USER 1000:1000
ENTRYPOINT ["node", "aktualizace-cli.mjs", "aktualizator", "--zapis"]

FROM node:24-bookworm-slim AS brana
WORKDIR /app
COPY --from=sestaveni /app/node_modules/ node_modules/
COPY --from=sestaveni /app/spoustec.mjs ./
COPY --from=sestaveni /app/server.mjs obraz/
COPY migrations-postgres/ obraz/migrations-postgres/
RUN mkdir /data /app/verze /app/proces && chown node:node /data /app/verze /app/proces
USER node
CMD ["node", "spoustec.mjs"]
