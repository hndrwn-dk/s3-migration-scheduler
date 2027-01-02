# Changelog

All notable changes to the S3 Migration Scheduler project will be documented in this file.

The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.0.0/),
and this project adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## [Unreleased]

### Changed
- The guides explain how to run the app on a Mac with the Docker image

## [1.3.2] - 2027-01-01

### Changed
- Desktop packaging tools updated
- The Docker image and all desktop packages use `mcli` RELEASE.2026-12-26T00-00-00Z, a [maintained open source fork](https://github.com/pgsty/mc) of the MinIO Client, instead of `mc`. Saved connections are kept. See `third_party/mcli/README.md`
- The Docker image is about a quarter of its earlier size. It is based on Debian 13 and no longer contains compilers, Python or npm
- The health checks use Node.js. `curl` is still in the image for older `docker-compose.yml` files, and will be removed in a later version
- The desktop app includes Node.js 22, so it no longer has to be installed on the computer
- The Linux and Windows install guides name the current packages

### Fixed
- The client in the repository is marked as executable, so it starts on Linux
- Server log messages show ids and paths with unusual characters as they are, on one line

## [1.3.1] - 2026-12-30

### Added
- A lightweight Windows app built with Tauri, as a preview next to the Electron app. It includes Node.js, uses the same migration history, and asks before it closes during a migration. See `tauri-app/README.md`

### Changed
- The client is built with Vite and tested with Vitest. `npm start`, `npm run build` and `npm test` still work, the output folder is still `client/build`, and `REACT_APP_API_URL` and `REACT_APP_WS_URL` keep their names. See `client/README.md`
- The page title and web app name are "S3 Migration Scheduler"
- Desktop packaging tools updated

### Fixed
- The Docker image serves the web page without `-e NODE_ENV=production`. The short `docker run` command in the README showed "Route not found" before
- Docker and desktop builds leave out the local state of developer tools
- Starting the app a second time no longer marks the running migrations of the first one as failed
- The dashboard totals come from the server again. `GET /api/migration/status` answered with 404 before
- The connection form refuses an alias name with unsupported characters before it is sent

## [1.3.0] - 2026-12-25

### Changed
- `DB_PATH` and `LOG_PATH` choose where the server stores its database and logs. They were ignored before
- The Docker image stores the database in `/app/data` and logs in `/app/logs`, and `docker-compose.yml` uses named volumes for them. See `docs/docker/README.md` to bring over the history of an earlier container
- The desktop app stores its database and logs in the user's data folder. An existing history is copied there when you update
- The Docker image includes the last open source MinIO client release, from GitHub and checked against its checksum
- The server listens on `127.0.0.1` by default. Set `HOST` to listen elsewhere; the Docker image sets `0.0.0.0` inside the container
- `docker-compose.yml` and the documented `docker run` commands publish port 5000 on this machine only
- API and WebSocket requests are accepted from the app itself and from the addresses in `FRONTEND_URL`, which can now hold a comma separated list
- The MinIO client is started directly with an argument list, so prefixes and exclude patterns can contain spaces
- Alias, bucket, path and migration option values are validated before use
- Migrations, bucket listings and bucket details need aliases that are already configured. Migrations check again when they run
- The assistant API key is kept for the server it was entered for. Enter it again after changing the base URL to another server. `AI_API_KEY` is used only with the server in `AI_BASE_URL`
- Migrations no longer stop after five minutes
- Reconciliation looks up object sizes a few at a time, for the first 1,000 differences. Every difference is still listed and counted
- Docker image moved to Node.js 22
- Docker and desktop builds package only the server source and its modules. Local data, logs and `.env` files stay on the build machine, so pass settings to the container as environment variables
- Dependencies updated. The desktop app moves from Electron 28 to 45 and electron-builder from 24 to 26
- Building from source needs Node.js 22.12 or later

### Fixed
- Updating the desktop app or replacing the Docker container no longer removes the migration history
- The Docker image builds again. The MinIO client is no longer available from its earlier address
- S3 connections can be saved in the Docker container. The user it runs as had no home folder before
- A migration is marked `failed`, with the MinIO client's message, when its buckets cannot be listed or compared after the copy. It was marked `verified` before
- Buckets with more than a few thousand objects are counted in full during reconciliation
- Every difference the MinIO client reports is counted, including folder markers (keys that end in `/`) and names that start with `unknown`. A migration with only such differences was marked `verified` before
- A comparison line that cannot be read marks the migration `failed`
- Long lists of differences keep the first 1,000 of each kind. The status, history, logs and assistant summary use the exact totals
- Large-scale reconciliation runs to the end and reports missing, extra and changed objects. It stopped with an error at the start before
- A listing or database error during large-scale reconciliation marks the migration `failed`
- Buckets with more than 100,000 objects are recognised and use large-scale reconciliation, which also compares ETags of objects that were not uploaded in parts

### Removed
- `POST /api/buckets/test-command`
- Unused packages, including `sqlite3` and `multer`

## [1.2.0] - 2026-09-30

### Added
- OpenAI-compatible assistant for failed migrations, reconciliation summaries, and migration setting suggestions
- Settings screen for base URL, model, and a server-side API key
- Build scripts for Linux, Windows, macOS, and Docker pinned to 1.2.0
- Docker image tags `1.2.0`, `v1.2.0`, and `latest`

### Changed
- Application version updated from 1.1.0 to 1.2.0 across packages, the health endpoint, and packaging scripts
- Dashboard and header layout tightened around the assistant actions

## [1.1.0] - 2025-01-14

### Added
- **🐳 Complete Docker Hub Integration**
  - Pre-built Docker images available at `hndrwn/s3-migration-scheduler:1.1.0`
  - Docker Compose configuration for one-command deployment
  - Automated build and push scripts for Windows (`docker-build-and-push.bat`) and Linux (`docker-build-and-push.sh`)
  - Production-ready Docker configuration with health checks and volume mounting
  - Comprehensive `.dockerignore` for optimized builds

- **🗂️ Enhanced Bucket Selector for Large-Scale Deployments**
  - Improved performance for environments with thousands of buckets
  - Advanced bucket filtering and search capabilities
  - Better user experience with responsive UI components
  - Optimized API calls for faster bucket loading

- **🛠️ Enhanced Development Experience**
  - New `dev:stable` npm script for concurrent client/server development
  - Individual component scripts: `client:start`, `server:dev`, `server:start`
  - Unified dependency management with `install:all` script
  - Better error handling in build processes

- **📚 Documentation Enhancements**
  - Comprehensive Docker deployment guide (`docs/DOCKER.md`)
  - Build instructions for all platforms with troubleshooting
  - Production deployment examples for Docker Swarm and Kubernetes
  - API health check endpoint documentation

- **🔧 Infrastructure Improvements**
  - Health check endpoints (`/api/health`) for production monitoring
  - Docker Compose configuration with MinIO for testing
  - Cross-platform build scripts with proper directory navigation
  - Volume mounting for persistent data and configuration

### Changed
- **📦 Version Consistency**: Updated all packages to version 1.1.0
  - Root package: `1.0.0` → `1.1.0`
  - Electron app: `1.0.0` → `1.1.0`
  - Server: `1.0.0` → `1.1.0`
  - Client: `0.1.0` → `1.1.0`

- **👤 Author Information**: Updated author metadata across all packages
  - Consistent author information for project maintainability
  - Updated contact information in package.json files

### Fixed
- **🔧 Missing `dev:stable` Script**: Added the missing npm script that was breaking startup scripts
- **🐳 Docker Build Script Issues**: Resolved Windows compatibility problems
  - Fixed Docker login detection on Windows
  - Removed problematic emoji encoding that caused display issues
  - Improved directory navigation with proper error handling
  - Added `call` prefix to npm commands to prevent script termination
  - Used `pushd/popd` for better directory stack management

- **📁 Directory Navigation**: Enhanced build processes
  - Fixed npm install directory context issues
  - Improved error handling with clear directory path outputs
  - Added validation for package.json files in both root and client directories

### Technical Details
- **Docker Images**: Multi-stage builds with efficient layer caching
- **Build Scripts**: Cross-platform compatibility with Windows batch and Linux shell scripts
- **Development Tools**: Concurrent execution of client and server for improved developer experience
- **Health Monitoring**: Production-ready endpoints for container orchestration

### Deployment Options
- **Docker Hub**: `docker run -d -p 127.0.0.1:5000:5000 hndrwn/s3-migration-scheduler:1.1.0`
- **Docker Compose**: `docker-compose up -d` for full stack deployment
- **Traditional**: Enhanced with `npm run install:all` and `npm run dev:stable`

## [1.0.0] - 2025-01-07

### Added
- **🎉 Initial Production Release**
- **🖥️ Desktop Application Support**
  - Full Electron-based desktop application for Windows, Linux, and macOS
  - Windows installer, portable, and ZIP distribution options
  - Professional UI with modern React interface

- **🏆 Enterprise-Grade Reconciliation System**
  - Handles millions of objects efficiently with streaming technology
  - 3-tier object detection system for accurate counting
  - Database-driven comparison for lightning-fast difference analysis
  - Memory-efficient processing for massive S3 buckets
  - Progressive verification with checkpoint-based resumable reconciliation

- **📅 Advanced Scheduling & Automation**
  - Cron-based scheduling with node-cron backend
  - One-time and recurring migration support
  - Timezone support for global deployments
  - Migration queuing with smart queue management
  - Countdown timers and reschedule/cancel options

- **💾 Persistent SQLite Database**
  - Complete migration history tracking
  - Configuration persistence
  - Large-scale reconciliation data storage
  - Detailed migration statistics and metrics

- **🔄 Real-time Monitoring**
  - WebSocket + Server-Sent Events (SSE) dual real-time connections
  - Live progress tracking with detailed statistics
  - Real-time dashboard with persistent data
  - Comprehensive error tracking and analysis

- **🌐 Multi-Cloud S3 Support**
  - AWS S3, Google Cloud Storage, Azure Blob Storage
  - MinIO, Wasabi, and other S3-compatible services
  - Built-in MinIO client with no external dependencies
  - Connection testing and alias management

- **🔍 Detailed Reconciliation Reports**
  - Missing files, extra files, and size difference detection
  - File-level details with full paths and URLs
  - Actionable reconciliation modals
  - Comprehensive difference analysis

### Features
- **Migration Management**: Source/destination configuration, object filtering, bandwidth throttling
- **Progress Tracking**: Real-time updates with detailed statistics and error handling
- **Configuration**: S3 endpoint setup with connection validation
- **History**: Persistent migration tracking with status filtering
- **Logs**: Real-time monitoring with comprehensive reconciliation reports

### Technical Architecture
- **Frontend**: React 18.x with TypeScript 5.x
- **Backend**: Node.js 18.x with Express server
- **Database**: SQLite for persistence
- **Real-time**: WebSocket + SSE connections
- **Desktop**: Electron for cross-platform desktop apps
- **Scheduling**: node-cron for automation

---

## Release Asset Information

### v1.1.0 Release Assets
When creating the GitHub release, include these assets:

#### Desktop Applications
- `s3-migration-scheduler-1.1.0-win.exe` - Windows installer
- `s3-migration-scheduler-1.1.0-win-x64.zip` - Windows portable
- `s3-migration-scheduler-1.1.0.AppImage` - Linux AppImage
- `s3-migration-scheduler_1.1.0_amd64.deb` - Debian package
- `s3-migration-scheduler-1.1.0.dmg` - macOS disk image (if available)

#### Source Code
- `Source code (zip)` - Automatically generated by GitHub
- `Source code (tar.gz)` - Automatically generated by GitHub

#### Docker
- Docker images available on Docker Hub: `hndrwn/s3-migration-scheduler:1.1.0`

### Links
- **Full Changelog**: https://github.com/hndrwn-dk/s3-migration-scheduler/compare/v1.0.0...v1.1.0
- **Docker Hub**: https://hub.docker.com/r/hndrwn/s3-migration-scheduler
- **Documentation**: https://github.com/hndrwn-dk/s3-migration-scheduler/blob/main/docs/