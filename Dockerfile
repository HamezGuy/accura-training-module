FROM node:20-alpine AS builder

WORKDIR /app

COPY package*.json ./
COPY vendor/ ./vendor/
RUN npm ci

COPY tsconfig.json ./
COPY src/ ./src/

RUN npm run build

FROM node:20-alpine AS runner

WORKDIR /app

ENV NODE_ENV=production

COPY package*.json ./
COPY vendor/ ./vendor/
RUN npm ci --omit=dev

COPY --from=builder /app/dist ./dist
# PLAN-26 T-16: only the reviewed catalog the compiled importer reads (npm run seed); quarantined seed content stays out.
COPY seed/course-catalog.json ./seed/course-catalog.json

EXPOSE 3002

USER node

CMD ["node", "dist/server.js"]
