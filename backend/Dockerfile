# Stage 1: Dependencies (all deps for tsx runtime)
FROM node:24-trixie-slim AS deps

WORKDIR /app

# Copy package files
COPY package*.json ./
COPY prisma ./prisma/

# Install ALL dependencies (tsx needs dev dependencies)
RUN npm ci && \
    npm cache clean --force

# Generate Prisma Client
RUN npx prisma generate

# Stage 2: Production runtime (Hardened)
FROM node:24-trixie-slim

WORKDIR /app

# Current Debian updates first, then runtime dependencies: ffmpeg for transcoding, libchromaprint1 and fpcalc for
# AcoustID fingerprints, openssl for Prisma.
RUN apt-get update && apt-get upgrade -y && apt-get install -y --no-install-recommends \
    ffmpeg \
    libchromaprint-tools \
    libchromaprint1 \
    tini \
    openssl \
    && rm -rf /var/lib/apt/lists/*

# Copy all node_modules (including tsx)
COPY --from=deps /app/node_modules ./node_modules
COPY --from=deps /app/package*.json ./
COPY --from=deps /app/prisma ./prisma

# Copy source code (will run with tsx, not compiled)
COPY src ./src
# Maintenance tooling: gen-pg-text-rules regenerates the Postgres text-rule
# tables and the TS/SQL parity fixture, and has to run where the database is. With no npm here, run it as
# `node node_modules/tsx/dist/cli.mjs scripts/gen-pg-text-rules.ts`.
COPY scripts ./scripts

# Copy healthcheck script, migration script, and shell entrypoint
COPY healthcheck.js ./
COPY migrate-safe.sh ./
COPY docker-entrypoint.sh /usr/local/bin/

# Create directories, fix line endings, set permissions, then remove dangerous tools. npm/npx go too: nothing at run
# time calls them (tsx and prisma start through node), and trivy scores the copy bundled with node HIGH.
RUN mkdir -p /app/cache/covers /app/cache/transcodes /app/logs /app/gpu-onnx && \
    sed -i 's/\r$//' /usr/local/bin/docker-entrypoint.sh && \
    sed -i 's/\r$//' /app/migrate-safe.sh && \
    chmod +x /usr/local/bin/docker-entrypoint.sh && \
    chmod +x /app/migrate-safe.sh && \
    chown -R node:node /app && \
    # Remove download/network utilities (prevents downloading malware)
    rm -f /usr/bin/wget /usr/bin/curl /bin/wget /bin/curl 2>/dev/null || true && \
    rm -f /usr/bin/nc /bin/nc /usr/bin/ncat /usr/bin/netcat 2>/dev/null || true && \
    rm -f /usr/bin/ftp /usr/bin/tftp /usr/bin/telnet 2>/dev/null || true && \
    rm -rf /usr/local/lib/node_modules/npm /usr/local/lib/node_modules/corepack \
        /usr/local/bin/npm /usr/local/bin/npx /usr/local/bin/corepack /usr/local/bin/yarn /usr/local/bin/yarnpkg

# Use non-root user
USER node

EXPOSE 3006

# Health check using Node.js (no wget needed)
HEALTHCHECK --interval=30s --timeout=10s --start-period=40s --retries=3 \
    CMD ["node", "healthcheck.js"]

# Use tini for proper signal handling
ENTRYPOINT ["/usr/bin/tini", "--", "docker-entrypoint.sh"]
CMD ["node", "node_modules/tsx/dist/cli.mjs", "src/index.ts"]
