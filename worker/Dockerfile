FROM node:20-slim AS build
WORKDIR /app
COPY package*.json ./
# --ignore-scripts: better-sqlite3 (devDep, SOLO para tests) intenta compilar un binario
# nativo con node-gyp/Python, ausente en node:20-slim → rompía el build. El worker NO usa
# better-sqlite3 en runtime (usa postgres) y tsc solo necesita los tipos, no el binario.
RUN npm ci --ignore-scripts
COPY . .
RUN npx tsc -p tsconfig.json

FROM node:20-slim
WORKDIR /app
COPY package*.json ./
RUN npm ci --omit=dev
COPY --from=build /app/dist ./dist
CMD ["node", "dist/worker/server.js"]
