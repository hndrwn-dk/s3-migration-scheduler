# S3 Migration Scheduler - Production Docker Build (Clean Install)
FROM node:22.23.4-slim

# Install system dependencies
RUN apt-get update && apt-get install -y \
    python3 \
    python3-pip \
    python3-dev \
    make \
    g++ \
    sqlite3 \
    curl \
    wget \
    && rm -rf /var/lib/apt/lists/*

WORKDIR /app

# MinIO client: the last open source release, checked against its published checksum.
# dl.min.io no longer serves these files.
RUN set -eu; \
    release=RELEASE.2025-08-13T08-35-41Z; \
    arch="$(dpkg --print-architecture)"; \
    case "$arch" in \
        amd64) sum=01f866e9c5f9b87c2b09116fa5d7c06695b106242d829a8bb32990c00312e891 ;; \
        arm64) sum=14c8c9616cfce4636add161304353244e8de383b2e2752c0e9dad01d4c27c12c ;; \
        *) echo "No MinIO client checksum for $arch" >&2; exit 1 ;; \
    esac; \
    wget -q "https://github.com/minio/mc/releases/download/$release/mc.linux-$arch.$release" -O /usr/local/bin/mc; \
    echo "$sum  /usr/local/bin/mc" | sha256sum -c -; \
    chmod +x /usr/local/bin/mc; \
    mc --version

# Copy package.json files first (for better Docker layer caching)
COPY server/package*.json ./server/
COPY client/package*.json ./client/

# Install and build dependencies from scratch in Linux environment
RUN cd server && npm ci --omit=dev && npm cache clean --force
# npm skips the native part of the build tool without an error when its download
# fails, so load it here. Otherwise Docker keeps the incomplete step.
RUN cd client && npm ci && node -e "import('vite')" && npm cache clean --force

# Copy and build frontend
COPY client/ ./client/
RUN cd client && npm run build

# Copy backend source
COPY server/ ./server/

# Create app user for security. The fixed ids let people give it access to a
# mounted folder, and the MinIO client keeps its aliases in the home directory.
RUN groupadd -r -g 999 nodejs && useradd -r -u 999 -g nodejs -m nodejs

# Create data and logs directories
RUN mkdir -p /app/data /app/logs && \
    chown -R nodejs:nodejs /app

# Add health check
HEALTHCHECK --interval=30s --timeout=10s --start-period=40s --retries=3 \
    CMD curl -f http://localhost:5000/api/health || exit 1

USER nodejs

# The server serves the web page only in production mode.
ENV NODE_ENV=production

# Listen on all container interfaces. Published ports decide who can connect.
ENV HOST=0.0.0.0

# Keep the database and logs in the folders that are mounted as volumes.
ENV DB_PATH=/app/data/migrations.db
ENV LOG_PATH=/app/logs

WORKDIR /app/server

EXPOSE 5000

# Start the application
CMD ["npm", "start"]
