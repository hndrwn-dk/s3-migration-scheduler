# S3 Migration Scheduler - Production Docker Build
#
# The first stages need compilers and npm. Only their results are copied into
# the last one, which is the image that people run.

FROM node:22.23.4-trixie-slim AS build

# The compilers are only used when a module has no ready-made file for this system.
RUN apt-get update && \
    apt-get install -y --no-install-recommends ca-certificates curl python3 make g++ && \
    rm -rf /var/lib/apt/lists/*

# mcli: a maintained open source fork of the MinIO client, checked against its
# published checksums. See third_party/mcli/README.md.
COPY third_party/mcli/SHA256SUMS /tmp/mcli/
RUN set -eu; \
    cd /tmp/mcli; \
    release=RELEASE.2026-12-26T00-00-00Z; \
    arch="$(dpkg --print-architecture)"; \
    file="mcli_20261226000000.0.0_linux_$arch.tar.gz"; \
    curl -fsSLO "https://github.com/pgsty/mc/releases/download/$release/$file"; \
    grep "  $file\$" SHA256SUMS > expected; \
    sha256sum -c expected; \
    tar -xzf "$file" mcli; \
    install -m 755 mcli /usr/local/bin/mcli; \
    mcli --version

WORKDIR /app

# Copy package.json files first (for better Docker layer caching)
COPY server/package*.json ./server/
COPY client/package*.json ./client/

RUN cd server && npm ci --omit=dev
# npm skips the native part of the build tool without an error when its download
# fails, so load it here. Otherwise Docker keeps the incomplete step.
RUN cd client && npm ci && node -e "import('vite')"

# Copy and build frontend
COPY client/ ./client/
RUN cd client && npm run build

FROM node:22.23.4-trixie-slim

# The app needs Node.js, but not npm or yarn. curl stays for the health checks in
# the docker-compose.yml files of earlier versions.
RUN apt-get update && apt-get upgrade -y && \
    apt-get install -y --no-install-recommends ca-certificates curl && \
    rm -rf /var/lib/apt/lists/* /usr/local/lib/node_modules /opt/yarn-* \
        /usr/local/bin/npm /usr/local/bin/npx /usr/local/bin/corepack \
        /usr/local/bin/yarn /usr/local/bin/yarnpkg

WORKDIR /app

COPY --from=build /usr/local/bin/mcli /usr/local/bin/mcli
COPY third_party/mcli/ /usr/share/doc/mcli/

# Create app user for security. The fixed ids let people give it access to a
# mounted folder, and mcli keeps its aliases in the home directory.
# It can write to the data and logs directories, but not to the app itself.
RUN groupadd -r -g 999 nodejs && useradd -r -u 999 -g nodejs -m nodejs && \
    mkdir -p /app/data /app/logs && \
    chown nodejs:nodejs /app/data /app/logs

COPY --from=build /app/client/build ./client/build
COPY server/ ./server/
COPY --from=build /app/server/node_modules ./server/node_modules

# Add health check
HEALTHCHECK --interval=30s --timeout=10s --start-period=40s --retries=3 \
    CMD ["node", "-e", "fetch('http://localhost:5000/api/health').then((r) => process.exit(r.ok ? 0 : 1), () => process.exit(1))"]

USER nodejs

# The server serves the web page only in production mode.
ENV NODE_ENV=production

# Listen on all container interfaces. Published ports decide who can connect.
ENV HOST=0.0.0.0

# Keep the database and logs in the folders that are mounted as volumes.
ENV DB_PATH=/app/data/migrations.db
ENV LOG_PATH=/app/logs

# The folder that earlier versions used for the aliases.
ENV MC_CONFIG_DIR=/home/nodejs/.mc

WORKDIR /app/server

EXPOSE 5000

# Start the application
CMD ["node", "index.js"]
