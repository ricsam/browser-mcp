# syntax=docker/dockerfile:1.7
# Bun 1.4.5 (Debian), pinned to Docker Hub's multi-arch index digest. Override the whole
# reference (BUN_IMAGE) to build on another Bun image.
ARG BUN_IMAGE=oven/bun:1.4.5-debian@sha256:3dddea58e1f8f2240eca906b023fedb944f9a8352515a35309fd0c879fe00aaa
FROM ${BUN_IMAGE} AS build
WORKDIR /app
# The frontend has its own dependency graph and lockfile.
COPY package.json bun.lock ./
RUN bun install --frozen-lockfile
COPY frontend/package.json frontend/bun.lock ./frontend/
RUN cd frontend && bun install --frozen-lockfile
COPY . .
ARG EDITION=community
RUN case "$EDITION" in community|managed) ;; *) echo 'EDITION must be community or managed' >&2; exit 1;; esac \
    && EDITION="$EDITION" bun scripts/build.ts \
    && test -s dist/server.js && test -s dist/migrate.js && test -d dist/web

FROM ${BUN_IMAGE} AS runtime
ARG EDITION=community
LABEL org.opencontainers.image.title="Browser MCP" \
      io.browser-mcp.edition="${EDITION}"
WORKDIR /app
ENV NODE_ENV=production
COPY --from=build --chown=bun:bun /app/dist ./dist
USER bun
EXPOSE 3000
HEALTHCHECK --interval=30s --timeout=5s --start-period=20s --retries=3 \
  CMD bun -e "const r = await fetch('http://127.0.0.1:3000/healthz'); process.exit(r.ok ? 0 : 1)"
CMD ["bun", "dist/server.js"]
