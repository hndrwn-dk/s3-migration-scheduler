const express = require('express');
const cors = require('cors');
const helmet = require('helmet');
const rateLimit = require('express-rate-limit');
const WebSocket = require('ws');
const http = require('http');
const path = require('path');
const { resolveClientBuildPath } = require('./services/clientBuildPath');
require('dotenv').config();

const migrationRoutes = require('./routes/migration');
const bucketsRoutes = require('./routes/buckets');
const { createAiRouter } = require('./routes/ai');
const { initializeWebSocket } = require('./services/websocket');
const { createRequestGuard, parseAllowedOrigins, resolveListenHost } = require('./services/requestGuard');

// The request guard below checks the Origin of every API request; there are no login cookies.
// nosemgrep: javascript.express.security.audit.express-check-csurf-middleware-usage.express-check-csurf-middleware-usage
const app = express();
// Listens on this machine only by default. A reverse proxy adds HTTPS for a network.
// nosemgrep: problem-based-packs.insecure-transport.js-node.using-http-server.using-http-server
const server = http.createServer(app);
const allowedOrigins = parseAllowedOrigins(process.env.FRONTEND_URL);
const requestGuard = createRequestGuard({ allowedOrigins });

// Security middleware
app.use(helmet());
app.use(requestGuard.middleware);
app.use(cors({
  origin: allowedOrigins,
  credentials: true
}));

// Rate limiting
const limiter = rateLimit({
  windowMs: 15 * 60 * 1000, // 15 minutes
  max: 100 // limit each IP to 100 requests per windowMs
});
app.use(limiter);

// Body parsing middleware
app.use(express.json({ limit: '10mb' }));

// API routes
app.use('/api/migration', migrationRoutes);
app.use('/api/buckets', bucketsRoutes);
app.use('/api/ai', createAiRouter());

// Health check endpoint
app.get('/api/health', (req, res) => {
  res.json({ 
    status: 'healthy', 
    timestamp: new Date().toISOString(),
    version: require('./package.json').version
  });
});

// Serve static files from React build (for production).
// Docker keeps the files in ../client/build. The desktop package copies them to ../client.
if (process.env.NODE_ENV === 'production') {
  const clientBuildPath = resolveClientBuildPath({
    serverDir: __dirname,
    envPath: process.env.CLIENT_BUILD_PATH
  });

  if (clientBuildPath) {
    app.use(express.static(clientBuildPath));
    app.get('*', (req, res) => {
      res.sendFile(path.join(clientBuildPath, 'index.html'));
    });
  } else {
    console.error('React build was not found. Expected client/build/index.html or client/index.html next to the server.');
  }
}

// Error handling middleware
app.use((err, req, res, next) => {
  console.error('Error:', err);
  res.status(err.status || 500).json({
    error: {
      message: err.message || 'Internal server error',
      ...(process.env.NODE_ENV === 'development' && { stack: err.stack })
    }
  });
});

// 404 handler
app.use((req, res) => {
  res.status(404).json({ error: { message: 'Route not found' } });
});

// Initialize WebSocket server
const wss = initializeWebSocket(server, { verifyClient: requestGuard.verifyClient });

const minioClient = require('./services/minioClient');
const cronScheduler = require('./services/cronScheduler');

const PORT = process.env.PORT || 5000;
const HOST = resolveListenHost();

// Another server that uses this port may share the database. Its running
// migrations are not stuck, so touch them only after getting the port.
server.listen(PORT, HOST, () => {
  minioClient.failUnfinishedMigrations();
  cronScheduler.start();
  console.log('Cron migration scheduler initialized');
  console.log(`Server running on port ${PORT} (${HOST})`);
  console.log(`Dashboard available at http://localhost:${PORT}`);
  console.log(`WebSocket server initialized`);
});

// Graceful shutdown
process.on('SIGTERM', () => {
  console.log('SIGTERM received. Shutting down gracefully...');
  
  // Shutdown cron scheduler
  cronScheduler.stop();
  
  server.close(() => {
    console.log('Process terminated');
  });
});

module.exports = { app, server, wss };