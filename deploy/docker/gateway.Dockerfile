FROM node:24-bookworm-slim AS admin
WORKDIR /app
COPY frontend/admin-vue/package.json frontend/admin-vue/package-lock.json ./
RUN npm ci
COPY frontend/admin-vue/ ./
ARG OIDC_ISSUER
ARG OIDC_ADMIN_CLIENT_ID
ARG OIDC_ADMIN_AUDIENCE
ARG OIDC_ADMIN_AUDIENCE_PARAMETER=audience
ARG UNIFIED_USER_ORIGIN
ARG ACCOUNT_SELF_SERVICE=false
RUN VITE_OIDC_AUTHORITY="$OIDC_ISSUER" \
    VITE_OIDC_CLIENT_ID="$OIDC_ADMIN_CLIENT_ID" \
    VITE_OIDC_AUDIENCE="$OIDC_ADMIN_AUDIENCE" \
    VITE_OIDC_AUDIENCE_PARAMETER="$OIDC_ADMIN_AUDIENCE_PARAMETER" \
    VITE_ACCOUNT_SELF_SERVICE="$ACCOUNT_SELF_SERVICE" VITE_UNIFIED_USER_ORIGIN="$UNIFIED_USER_ORIGIN" npm run build

FROM node:24-bookworm-slim AS user-ui
WORKDIR /app
COPY frontend/user/package.json frontend/user/package-lock.json ./
RUN npm ci
COPY frontend/user/ ./
ARG OIDC_ISSUER
ARG OIDC_USER_CLIENT_ID
ARG OIDC_USER_AUDIENCE
ARG OIDC_USER_AUDIENCE_PARAMETER=audience
ARG UNIFIED_ADMIN_ORIGIN
ARG ACCOUNT_SELF_SERVICE=false
RUN VITE_OIDC_AUTHORITY="$OIDC_ISSUER" \
    VITE_OIDC_CLIENT_ID="$OIDC_USER_CLIENT_ID" \
    VITE_OIDC_AUDIENCE="$OIDC_USER_AUDIENCE" \
    VITE_OIDC_AUDIENCE_PARAMETER="$OIDC_USER_AUDIENCE_PARAMETER" \
    VITE_ACCOUNT_SELF_SERVICE="$ACCOUNT_SELF_SERVICE" VITE_UNIFIED_ADMIN_ORIGIN="$UNIFIED_ADMIN_ORIGIN" npm run build

FROM nginx:1.28-alpine
RUN rm /etc/nginx/conf.d/default.conf
COPY --from=admin /app/dist/ /usr/share/nginx/admin/
COPY --from=user-ui /app/dist/ /usr/share/nginx/user/
COPY deploy/docker/nginx/*.template /etc/nginx/templates/
COPY deploy/docker/nginx/*.conf /etc/nginx/snippets/
