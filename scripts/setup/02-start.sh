#!/bin/bash

# S3 Migration Dashboard Startup Script

echo "Starting S3 Migration Dashboard..."

# Check if MinIO client is available
if ! command -v mcli >/dev/null 2>&1; then
    echo "Warning: MinIO client (mcli) not found in PATH"
    echo "Migrations will not work without MinIO client installed"
    echo "Visit: https://github.com/pgsty/mc/releases"
    echo ""
fi

# Start the application
echo "Dashboard will be available at: http://localhost:3000"
echo "API server will be available at: http://localhost:5000"
echo ""
echo "Press Ctrl+C to stop the application"
echo "Using stable mode (no auto-restart during migrations)"
echo ""

npm run dev:stable