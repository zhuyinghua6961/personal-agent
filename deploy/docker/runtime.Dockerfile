FROM node:24-bookworm-slim AS build
WORKDIR /app
COPY agent-runtime/package.json agent-runtime/package-lock.json ./
RUN npm ci
COPY agent-runtime/tsconfig.json ./
COPY agent-runtime/src ./src
RUN npm run build && npm prune --omit=dev

FROM node:24-bookworm-slim
ENV NODE_ENV=production
WORKDIR /app
COPY --from=build /app/package.json ./
COPY --from=build /app/node_modules ./node_modules
COPY --from=build /app/dist ./dist
COPY backend-go/internal/timeouts/defaults.env /backend-go/internal/timeouts/defaults.env
RUN install -d -o node -g node -m 0700 /var/lib/runtime-billing
USER node
EXPOSE 3001
CMD ["node", "dist/index.js"]
