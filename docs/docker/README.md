# S3 Migration Scheduler - Docker Deployment

## 🚀 Quick Start with Docker Compose

### Start the Application
```bash
# Start the application
docker-compose up -d

# Check if containers are running
docker-compose ps

# View logs
docker-compose logs -f
```

### Access the Application
- **Web Interface**: http://localhost:5000
- **API Health**: http://localhost:5000/api/health

## 🍎 Mac
There is no Mac desktop package. Use the Docker image with [Docker Desktop](https://docs.docker.com/desktop/setup/install/mac-install/):

```bash
docker run -d --platform linux/amd64 \
  --name s3-migration-scheduler \
  -p 127.0.0.1:5000:5000 \
  -v s3-migration-data:/app/data \
  -v s3-migration-logs:/app/logs \
  hndrwn/s3-migration-scheduler:1.3.2
```

Then open http://localhost:5000.

- **Apple silicon:** the image is built for Intel/AMD processors, so `--platform linux/amd64` is needed. Docker Desktop emulates that processor, which makes the app slower than on an Intel/AMD computer.
- **Port 5000 is already in use:** macOS uses this port for AirPlay. Turn off **AirPlay Receiver** in System Settings > General > AirDrop & Handoff, then start the container again. Keep port 5000, because the web page only connects to that port.

## 🔧 Management Commands

### Container Management
```bash
# Start the application
docker-compose up -d

# Stop the application
docker-compose down

# Restart the application
docker-compose restart

# View real-time logs
docker-compose logs -f

# View logs with timestamps
docker-compose logs -t
```

### Health and API Testing
```bash
# Check application health
curl http://localhost:5000/api/health

# Test API endpoints
curl http://localhost:5000/api/migration

# Check container health status
docker-compose ps
```

## 📁 Volume Mounts

The application uses the following volume mounts for data persistence:

```yaml
volumes:
  - data:/app/data    # Migration database and user data
  - logs:/app/logs    # Migration logs
```

Docker Compose puts the project name in front of the volume names, for example `s3-migration-scheduler_data`. `docker volume ls` lists them.

### Keep the Data in a Folder Instead
The server runs as user `999` in the container. On Linux, give that user access before mounting a folder:
```bash
mkdir -p data logs
sudo chown 999:999 data logs
# then use -v ./data:/app/data -v ./logs:/app/logs
```

### Updating From a Version Before 1.3.0
Earlier images stored the history outside the mounted folders. Copy it out of the existing container before removing it. Run these commands with your container and volume names:
```bash
docker stop s3-migration-scheduler
docker cp s3-migration-scheduler:/app/server/data ./old-data
docker cp s3-migration-scheduler:/app/server/logs ./old-logs
docker run --rm --user root \
  -v ./old-data:/old/data -v ./old-logs:/old/logs \
  -v s3-migration-scheduler_data:/app/data -v s3-migration-scheduler_logs:/app/logs \
  hndrwn/s3-migration-scheduler:1.3.2 \
  sh -c "cp -a /old/data/. /app/data/ && cp -a /old/logs/. /app/logs/ && chown -R 999:999 /app/data /app/logs"
```
Then remove the old container and start the new one with the same volumes. S3 aliases are not part of the volumes, so add them again.

## 🌐 Access Points

After starting with `docker-compose up -d`:

- **Web Interface**: http://localhost:5000
- **API Health**: http://localhost:5000/api/health
- **API Endpoints**: http://localhost:5000/api/migration

## 🎯 System Requirements

### Minimum Requirements
- **Docker**: 20.10+
- **Docker Compose**: 2.0+
- **RAM**: 2GB available
- **Disk**: 1GB free space
- **Network**: Internet access for S3 operations

### Recommended
- **RAM**: 4GB+ for large migrations
- **SSD**: For better database performance
- **Stable Network**: For reliable S3 transfers

## 🔍 Troubleshooting

### Common Issues

**Container won't start:**
```bash
# Check logs
docker-compose logs

# Check if port 5000 is available
netstat -tlnp | grep 5000
```

**Frontend not loading:**
```bash
# Check container status
docker-compose ps

# View detailed logs
docker-compose logs -f
```

**API not responding:**
```bash
# Test health endpoint
curl http://localhost:5000/api/health

# Check container logs
docker-compose logs
```

### Useful Commands

```bash
# View all containers
docker-compose ps

# View container logs
docker-compose logs <service_name>

# Execute commands in running container
docker-compose exec s3-migration-scheduler /bin/bash

# Monitor resource usage
docker stats

# Clean up unused resources
docker system prune
```

## 📚 Additional Resources

- **[Main Documentation](../../README.md)** - Complete project overview
- **[Windows Installation](../windows/README.md)** - Desktop application
- **[Linux Installation](../linux/README.md)** - Native Linux packages

## 🆘 Support

If you encounter issues:

1. **Check container logs**: `docker-compose logs`
2. **Verify health endpoint**: `curl http://localhost:5000/api/health`
3. **Report issues**: [GitHub Issues](https://github.com/hndrwn-dk/s3-migration-scheduler/issues)

---

**Need help?** Open an issue on [GitHub](https://github.com/hndrwn-dk/s3-migration-scheduler/issues) with your Docker logs and error details!