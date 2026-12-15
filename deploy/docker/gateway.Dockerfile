FROM node:24-bookworm-slim AS admin
WORKDIR /app/admin-vue
COPY frontend/admin-vue/package.json frontend/admin-vue/package-lock.json ./
RUN npm ci
COPY frontend/admin-vue/ ./
COPY frontend/workspace.css frontend/session-activity.ts frontend/theme.ts frontend/dialog.ts ../
ARG ACCOUNT_SELF_SERVICE=true
RUN VITE_ACCOUNT_SELF_SERVICE="$ACCOUNT_SELF_SERVICE" npm run build

FROM node:24-bookworm-slim AS user-ui
WORKDIR /app/user
COPY frontend/user/package.json frontend/user/package-lock.json ./
RUN npm ci
COPY frontend/user/ ./
COPY frontend/workspace.css frontend/session-activity.ts frontend/theme.ts frontend/dialog.ts frontend/toast.ts frontend/toast.css ../
ARG ACCOUNT_SELF_SERVICE=true
RUN VITE_ACCOUNT_SELF_SERVICE="$ACCOUNT_SELF_SERVICE" npm run build

FROM nginx:1.28-alpine
RUN rm /etc/nginx/conf.d/default.conf
COPY --from=admin /app/admin-vue/dist/ /usr/share/nginx/admin/
COPY --from=user-ui /app/user/dist/ /usr/share/nginx/user/
COPY deploy/docker/nginx/*.template /etc/nginx/templates/
COPY deploy/docker/nginx/*.conf /etc/nginx/snippets/
COPY backend-go/internal/timeouts/defaults.env /etc/nginx/timeout-defaults.env
COPY deploy/docker/nginx/15-timeouts.envsh /docker-entrypoint.d/15-timeouts.envsh
