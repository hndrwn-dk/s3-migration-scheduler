const { spawn, execFile } = require('child_process');
const fs = require('fs-extra');
const path = require('path');
const { v4: uuidv4 } = require('uuid');
const { broadcast } = require('./websocket');
const database = require('./database');
const { resolveProcessExitStatus, canResumeMigration } = require('./migrationExitStatus');
const streamingReconciliation = require('./streamingReconciliation');
const {
  invalid,
  assertAlias,
  assertBucketName,
  assertS3Path,
  assertEndpoint,
  assertCredential,
  buildMirrorArgs,
  findMcError,
  describeCommand
} = require('./mcCommand');

// execFile stops mc after 1 MB of output by default, which is only a few
// thousand objects.
const LISTING_MAX_BUFFER = 256 * 1024 * 1024;

// Buckets with more objects than this use the large-scale reconciliation.
const LARGE_SCALE_THRESHOLD = 100000;

// Each size lookup starts mc, so only a few run at once across all migrations.
// Differences past the limit are still reported, without looked-up sizes.
const MAX_PARALLEL_SIZE_LOOKUPS = 8;
const MAX_SIZED_DIFFERENCES = 1000;

function createLimiter(maxActive) {
  let active = 0;
  const waiting = [];
  return async (task) => {
    if (active < maxActive) {
      active++;
    } else {
      await new Promise((resolve) => waiting.push(resolve));
    }
    try {
      return await task();
    } finally {
      // Hand the slot to the next task, or free it.
      const next = waiting.shift();
      if (next) next();
      else active--;
    }
  };
}

const limitSizeLookups = createLimiter(MAX_PARALLEL_SIZE_LOOKUPS);

class MinioClientService {
  constructor() {
    // Detect MinIO client path
    this.mcPath = this.detectMcPath();
    this.activeMigrations = new Map();
    this.logDir = path.join(__dirname, '../logs');
    this.migrationsFile = path.join(this.logDir, 'migrations.json');
    // Cache for bucket listings to avoid repeated expensive operations
    this.bucketListingCache = new Map();
    this.cacheTimeout = 5 * 60 * 1000; // 5 minutes cache
    this.ensureLogDirectory();
    
    // Initialize migrations synchronously
    this.initializeMigrations();
  }

  detectMcPath() {
    if (process.env.MC_PATH) {
      return process.env.MC_PATH.replace(/^"(.*)"$/, '$1');
    }
    
    // Portable deployment - check project directory first
    // Server runs from /server directory, so go up one level to project root
    const projectRoot = path.join(process.cwd(), '..');
    const projectPaths = [
      path.join(projectRoot, process.platform === 'win32' ? 'mc.exe' : 'mc'), // Project root
      path.join(process.cwd(), process.platform === 'win32' ? 'mc.exe' : 'mc'), // Server folder  
      path.join(projectRoot, 'bin', process.platform === 'win32' ? 'mc.exe' : 'mc') // Bin folder
    ];
    
    console.log('Checking project paths for MinIO client:', projectPaths);
    for (const testPath of projectPaths) {
      console.log(`Checking: ${testPath} - exists: ${fs.existsSync(testPath)}`);
      if (fs.existsSync(testPath)) {
        console.log(`Found MinIO client at: ${testPath}`);
        return testPath;
      }
    }
    
    // If not found in project, check system locations as fallback
    if (process.platform === 'win32') {
      const systemPaths = [
        'C:\\Program Files\\Minio\\mc.exe',
        'C:\\Program Files\\MinIO\\mc.exe', 
        'C:\\Program Files (x86)\\Minio\\mc.exe',
        'C:\\Program Files (x86)\\MinIO\\mc.exe',
        'C:\\Windows\\System32\\mc.exe'
      ];
      
      for (const testPath of systemPaths) {
        if (fs.existsSync(testPath)) {
          console.log(`Found MinIO client at: ${testPath} (system fallback)`);
          return testPath;
        }
      }
    }
    
    // Final fallback to PATH
    console.log('MinIO client not found in project directory, falling back to PATH');
    return process.platform === 'win32' ? 'mc.exe' : 'mc';
  }

  // Runs mc directly, without a shell, so arguments are never interpreted.
  runMc(args, options, callback) {
    return execFile(this.mcPath, args, options, callback);
  }

  async ensureLogDirectory() {
    try {
      await fs.ensureDir(this.logDir);
    } catch (error) {
      console.error('Failed to create log directory:', error);
    }
  }

  initializeMigrations() {
    try {
      // Import existing JSON migrations to database on first run
      this.importJSONMigrations();
      
      // Clean up any invalid migrations in the database
      database.cleanupInvalidMigrations();
      
      // Load all migrations from database synchronously
      this.loadMigrationsSync();
    } catch (error) {
      console.error('Failed to initialize migrations:', error);
    }
  }

  loadMigrationsSync() {
    try {
      // Load all migrations from database
      const migrations = database.getAllMigrations();
      console.log(`🔄 loadMigrations: retrieved ${migrations.length} migrations from database`);
      this.activeMigrations.clear();
      
      // Clean up stale running migrations (older than 10 minutes)
      const tenMinutesAgo = new Date(Date.now() - 10 * 60 * 1000);
      let cleanedCount = 0;
      
      migrations.forEach(migration => {
        // Mark old running migrations as failed if they're stuck
        if ((migration.status === 'running' || migration.status === 'starting' || migration.status === 'reconciling') &&
            new Date(migration.startTime) < tenMinutesAgo) {
          migration.status = 'failed';
          migration.progress = 0;
          migration.endTime = migration.endTime || new Date().toISOString();
          migration.errors = migration.errors || [];
          migration.errors.push('Migration was terminated due to server restart or timeout');
          
          // Update in database
          database.updateMigration(migration.id, {
            status: migration.status,
            endTime: migration.endTime,
            errors: migration.errors
          });
          
          cleanedCount++;
        }
        this.activeMigrations.set(migration.id, migration);
      });
      
      console.log(`Loaded ${migrations.length} migrations from database, added ${this.activeMigrations.size} to activeMigrations`);
      if (cleanedCount > 0) {
        console.log(`Cleaned up ${cleanedCount} stale running migrations`);
      }
      
    } catch (error) {
      console.error('Failed to load migrations from database:', error);
    }
  }

  // Async version for external calls
  async loadMigrations() {
    return this.loadMigrationsSync();
  }

  importJSONMigrations() {
    try {
      const imported = database.importFromJSON(this.migrationsFile);
      if (imported > 0) {
        console.log(`Imported ${imported} existing migrations to database`);
        // Optionally backup and remove JSON file after successful import
        // fs.moveSync(this.migrationsFile, this.migrationsFile + '.backup');
      }
    } catch (error) {
      console.warn('Could not import JSON migrations:', error.message);
    }
  }

  async saveMigrations() {
    // This method is kept for backward compatibility but migrations are now automatically saved to database
    // No need to manually save to JSON file anymore
    console.log('Migrations are automatically persisted to database');
  }

  async checkMcInstallation() {
    return new Promise((resolve) => {
      this.runMc(['--version'], {}, (error, stdout, stderr) => {
        if (error) {
          resolve({ installed: false, error: error.message });
        } else {
          resolve({ installed: true, version: stdout.trim() });
        }
      });
    });
  }

  async configureAlias(aliasName, endpoint, accessKey, secretKey) {
    const args = [
      'alias', 'set',
      assertAlias(aliasName),
      assertEndpoint(endpoint),
      assertCredential(accessKey, 'Access key'),
      assertCredential(secretKey, 'Secret key')
    ];

    return new Promise((resolve, reject) => {
      this.runMc(args, {}, (error, stdout, stderr) => {
        if (error) {
          // error.message repeats the full command line, including the keys.
          const reason = stderr || `mc exited with ${error.code || error.signal || 'an error'}`;
          reject(new Error(`Failed to configure alias: ${reason}`));
        } else {
          resolve({ success: true, message: stdout.trim() });
        }
      });
    });
  }

  // Rejects unless every alias is known to mc. The list holds access keys, so
  // neither its output nor the original error is logged or passed on.
  async requireConfiguredAliases(...aliases) {
    const configured = await new Promise((resolve, reject) => {
      this.runMc(['alias', 'list', '--json'], {}, (error, stdout) => {
        if (error) {
          reject(new Error('Could not read the configured aliases'));
          return;
        }
        const names = new Set();
        stdout.split('\n').forEach((line) => {
          try {
            names.add(JSON.parse(line).alias);
          } catch (parseError) {
            // Not an alias entry.
          }
        });
        resolve(names);
      });
    });

    const missing = aliases.find((alias) => !configured.has(alias));
    if (missing !== undefined) {
      throw invalid(`Alias "${missing}" is not configured`);
    }
  }

  requireMigrationAliases({ source, destination }) {
    return this.requireConfiguredAliases(source.split('/')[0], destination.split('/')[0]);
  }

  async listBuckets(aliasName) {
    const args = ['ls', assertAlias(aliasName), '--json'];
    await this.requireConfiguredAliases(aliasName);

    return new Promise((resolve, reject) => {
      this.runMc(args, {}, (error, stdout, stderr) => {
        if (error) {
          reject(new Error(`Failed to list buckets: ${stderr || error.message}`));
        } else {
          try {
            const lines = stdout.trim().split('\n').filter(line => line);
            const buckets = lines.map(line => {
              const data = JSON.parse(line);
              return {
                name: data.key?.replace('/', '') || data.url?.split('/').pop(),
                size: data.size || 0,
                lastModified: data.lastModified || null,
                type: data.type || 'folder'
              };
            }).filter(bucket => bucket.type === 'folder');
            
            resolve(buckets);
          } catch (parseError) {
            // Fallback to non-JSON parsing
            const buckets = stdout.split('\n')
              .filter(line => line.trim())
              .map(line => {
                const parts = line.trim().split(/\s+/);
                return {
                  name: parts[parts.length - 1]?.replace('/', ''),
                  size: 0,
                  lastModified: null,
                  type: 'folder'
                };
              })
              .filter(bucket => bucket.name);
            
            resolve(buckets);
          }
        }
      });
    });
  }

  async getBucketInfo(aliasName, bucketName) {
    const args = ['du', `${assertAlias(aliasName)}/${assertBucketName(bucketName)}`, '--json'];
    await this.requireConfiguredAliases(aliasName);

    return new Promise((resolve, reject) => {
      this.runMc(args, {}, (error, stdout, stderr) => {
        if (error) {
          reject(new Error(`Failed to get bucket info: ${stderr || error.message}`));
        } else {
          try {
            const lines = stdout.trim().split('\n').filter(line => line);
            let totalSize = 0;
            let totalObjects = 0;

            lines.forEach(line => {
              try {
                const data = JSON.parse(line);
                if (data.size) {
                  totalSize += data.size;
                  totalObjects++;
                }
              } catch (e) {
                // Skip invalid JSON lines
              }
            });

            resolve({
              name: bucketName,
              totalSize,
              totalObjects,
              formattedSize: this.formatBytes(totalSize)
            });
          } catch (parseError) {
            resolve({
              name: bucketName,
              totalSize: 0,
              totalObjects: 0,
              formattedSize: '0 B'
            });
          }
        }
      });
    });
  }

  async startMigration(migrationConfig) {
    // Validate migration config
    if (!migrationConfig || !migrationConfig.source || !migrationConfig.destination) {
      throw new Error('Invalid migration config: source and destination are required');
    }
    buildMirrorArgs(migrationConfig);
    await this.requireMigrationAliases(migrationConfig);

    const migrationId = uuidv4();
    const logFile = path.join(this.logDir, `migration-${migrationId}.log`);
    
    // Determine execution type and status
    console.log(`DEBUG: Full migration config:`, JSON.stringify(migrationConfig, null, 2));
    console.log(`DEBUG: Migration config scheduledTime: ${migrationConfig.scheduledTime}`);
    console.log(`DEBUG: Migration config scheduledTime type: ${typeof migrationConfig.scheduledTime}`);
    console.log(`DEBUG: Current time: ${new Date().toISOString()}`);
    
    let isScheduled = false;
    
    if (migrationConfig.scheduledTime) {
      // Handle different datetime formats
      let scheduledDate;
      
      if (migrationConfig.scheduledTime.includes('T') && !migrationConfig.scheduledTime.includes('Z')) {
        // datetime-local format: "2025-08-03T16:25" (local time)
        // We need to treat this as local time, not UTC
        console.log(`DEBUG: Parsing datetime-local format: ${migrationConfig.scheduledTime}`);
        scheduledDate = new Date(migrationConfig.scheduledTime);
      } else {
        // ISO format or other: "2025-08-03T16:25:00.000Z"
        console.log(`DEBUG: Parsing ISO format: ${migrationConfig.scheduledTime}`);
        scheduledDate = new Date(migrationConfig.scheduledTime);
      }
      
      console.log(`DEBUG: Scheduled date object: ${scheduledDate}`);
      console.log(`DEBUG: Scheduled time ISO: ${scheduledDate.toISOString()}`);
      console.log(`DEBUG: Scheduled time local: ${scheduledDate.toLocaleString()}`);
      console.log(`DEBUG: Current time: ${new Date().toISOString()}`);
      console.log(`DEBUG: Current time local: ${new Date().toLocaleString()}`);
      
      isScheduled = scheduledDate > new Date();
      
      // Always store as ISO string for consistency
      migrationConfig.scheduledTime = scheduledDate.toISOString();
    }
    
    console.log(`DEBUG: isScheduled: ${isScheduled}`);
    
    const executionStatus = isScheduled ? 'scheduled' : 'immediate';
    const status = isScheduled ? 'scheduled' : 'starting';
    
    console.log(`DEBUG: Final status: ${status}, executionStatus: ${executionStatus}`);
    
    const migration = {
      id: migrationId,
      config: migrationConfig,
      status: status,
      progress: 0,
      startTime: new Date().toISOString(), // For scheduled migrations, this is creation time; will be updated when execution starts
      scheduledTime: migrationConfig.scheduledTime || null,
      executionStatus: executionStatus,
      logFile,
      errors: [],
      stats: {
        totalObjects: 0,
        transferredObjects: 0,
        totalSize: 0,
        transferredSize: 0,
        speed: 0
      }
    };

    // Check if migration already exists (prevent duplicates)
    if (this.activeMigrations.has(migrationId)) {
      throw new Error(`Migration ${migrationId} already exists`);
    }

    // Check for similar migration already running (same source/destination)
    const existingSimilar = Array.from(this.activeMigrations.values()).find(m => 
      m.config.source === migrationConfig.source && 
      m.config.destination === migrationConfig.destination && 
      ['starting', 'running'].includes(m.status)
    );
    
    if (existingSimilar) {
      throw new Error(`Similar migration already running: ${existingSimilar.id} (${migrationConfig.source} → ${migrationConfig.destination})`);
    }

    this.activeMigrations.set(migrationId, migration);
    
    // Save migration to database first, then broadcast
    try {
      database.insertMigration(migration);
      console.log(`Starting migration: ${migrationConfig.source} → ${migrationConfig.destination}`);
      
      // Immediately broadcast the new migration to clients
      this.broadcastMigrationUpdate(migration);
    } catch (error) {
      console.error('Failed to save migration to database:', error);
      this.activeMigrations.delete(migrationId); // Clean up on failure
      throw error;
    }

    if (isScheduled) {
      // For scheduled migrations, hand over to cron scheduler
      const cronScheduler = require('./cronScheduler');
      const scheduled = cronScheduler.scheduleMigration(migrationId, migrationConfig.scheduledTime);
      
      if (scheduled) {
        return { migrationId, status: 'scheduled', scheduledTime: migrationConfig.scheduledTime };
      } else {
        throw new Error('Failed to schedule migration');
      }
    } else {
      // For immediate migrations, execute right away
      try {
        await this.executeMigration(migration);
        return { migrationId, status: 'started' };
      } catch (error) {
        migration.status = 'failed';
        migration.errors.push(error.message);
        this.broadcastMigrationUpdate(migration);
        throw error;
      }
    }
  }

  async startScheduledMigration(migration) {
    console.log(`Starting scheduled migration: ${migration.id}`);
    
    try {
      // Update migration start time and status
      migration.startTime = new Date().toISOString();
      migration.status = 'starting';
      migration.executionStatus = 'running';
      
      // Add to active migrations
      this.activeMigrations.set(migration.id, migration);
      
      // Update database
      database.updateMigration(migration.id, migration);
      
      // Broadcast the status update
      this.broadcastMigrationUpdate(migration);
      
      // Execute the migration
      await this.executeMigration(migration);
      
    } catch (error) {
      console.error(`Scheduled migration ${migration.id} failed:`, error);
      migration.status = 'failed';
      migration.errors.push(error.message);
      migration.executionStatus = 'failed';
      
      // Update database and broadcast
      database.updateMigration(migration.id, migration);
      this.broadcastMigrationUpdate(migration);
    }
  }

  async executeMigration(migration) {
    const { source, destination } = migration.config;
    const args = buildMirrorArgs(migration.config);
    const command = describeCommand(args);

    // Scheduled jobs can run long after they were created, so check again.
    await this.requireMigrationAliases(migration.config);
    if (migration.stopIntent) {
      return; // Paused or cancelled during the check.
    }

    console.log(`Starting migration: ${command}`);

    // Create log file
    const logStream = fs.createWriteStream(migration.logFile, { flags: 'a' });
    logStream.write(`==========================================\n`);
    logStream.write(`S3 MIGRATION STARTED\n`);
    logStream.write(`==========================================\n`);
    logStream.write(`Migration ID: ${migration.id}\n`);
    logStream.write(`Started at: ${new Date().toISOString()}\n`);
    logStream.write(`Source: ${source}\n`);
    logStream.write(`Destination: ${destination}\n`);
    logStream.write(`Command: ${command}\n`);
    logStream.write(`Working directory: ${process.cwd()}\n`);
    logStream.write(`==========================================\n\n`);

    migration.status = 'running';
    this.broadcastMigrationUpdate(migration);

    // Set working directory to project root (where mc.exe is located)
    const projectRoot = path.join(process.cwd(), '..');
    
    const childProcess = spawn(this.mcPath, args, {
      stdio: ['ignore', 'pipe', 'pipe'],
      env: process.env,
      cwd: projectRoot, // Run from project root, not server directory
      windowsHide: true
      // No timeout: a copy runs until it finishes or the user stops it.
    });
    
    console.log(`Working directory set to: ${projectRoot}`);

    migration.process = childProcess;

    childProcess.stdout.on('data', (data) => {
      const output = data.toString();
      console.log('MC STDOUT:', JSON.stringify(output)); // Use JSON.stringify to see exact chars
      logStream.write(`STDOUT: ${output}`);
      
      // Enhanced logging: extract and log detailed file transfer information
      this.parseAndLogProgress(migration, output, logStream);
    });

    childProcess.stderr.on('data', (data) => {
      const error = data.toString();
      console.log('MC STDERR:', JSON.stringify(error)); // Use JSON.stringify to see exact chars
      logStream.write(`STDERR: ${error}`);
      migration.errors.push(error);
      // Some MinIO progress might come through stderr, try parsing it too
      this.parseAndLogProgress(migration, error, logStream);
      this.broadcastMigrationUpdate(migration);
    });

    childProcess.on('spawn', () => {
      console.log('MinIO process spawned successfully');
      const timestamp = new Date().toISOString();
      logStream.write(`[${timestamp}] PROCESS: MinIO migration process spawned successfully\n\n`);
      logStream.write(`TRANSFER LOG (Real-time file transfers will appear below):\n`);
      logStream.write(`${'='.repeat(60)}\n\n`);
    });

    childProcess.on('close', (code) => {
      logStream.write(`\n==========================================\n`);
      logStream.write(`MIGRATION COMPLETED\n`);
      logStream.write(`==========================================\n`);
      logStream.write(`Migration ID: ${migration.id}\n`);
      logStream.write(`Finished at: ${new Date().toISOString()}\n`);
      logStream.write(`Exit code: ${code}\n`);
      logStream.write(`Status: ${code === 0 ? 'SUCCESS' : 'FAILED'}\n`);
      // Only show Final Statistics section if we have meaningful data
      if (migration.stats.transferredObjects > 0 || migration.stats.transferredSize > 0) {
        logStream.write(`Final Statistics:\n`);
        if (migration.stats.totalObjects > 0) {
          logStream.write(`  - Objects transferred: ${migration.stats.transferredObjects}/${migration.stats.totalObjects}\n`);
        } else if (migration.stats.transferredObjects > 0) {
          logStream.write(`  - Objects transferred: ${migration.stats.transferredObjects}\n`);
        }
        logStream.write(`  - Data transferred: ${this.formatBytes(migration.stats.transferredSize)}\n`);
        if (migration.progress > 0) {
          logStream.write(`  - Progress: ${migration.progress.toFixed(1)}%\n`);
        }
      }
      logStream.write(`==========================================\n`);
      logStream.end();

      const nextStatus = resolveProcessExitStatus(code, migration.stopIntent);
      migration.status = nextStatus;
      migration.endTime = migration.endTime || new Date().toISOString();
      migration.progress = nextStatus === 'completed' ? 100 : migration.progress;
      migration.duration = (new Date().getTime() - new Date(migration.startTime).getTime()) / 1000;
      
      this.broadcastMigrationUpdate(migration);
      
      if (nextStatus === 'completed') {
        this.startReconciliation(migration);
      }
    });

    childProcess.on('error', (error) => {
      console.error('MinIO process spawn error:', error);
      const timestamp = new Date().toISOString();
      logStream.write(`\n[${timestamp}] PROCESS ERROR: ${error.message}\n`);
      logStream.write(`==========================================\n`);
      logStream.write(`MIGRATION FAILED\n`);
      logStream.write(`==========================================\n`);
      logStream.write(`Migration ID: ${migration.id}\n`);
      logStream.write(`Failed at: ${new Date().toISOString()}\n`);
      logStream.write(`Error: ${error.message}\n`);
      logStream.write(`Error code: ${error.code || 'UNKNOWN'}\n`);
      logStream.write(`Error path: ${error.path || 'UNKNOWN'}\n`);
      logStream.write(`==========================================\n`);
      logStream.end();
      
      migration.status = 'failed';
      migration.errors.push(`Process spawn error: ${error.message} (${error.code || 'UNKNOWN'})`);
      migration.endTime = new Date().toISOString();
      this.broadcastMigrationUpdate(migration);
    });
  }

  parseAndLogProgress(migration, output, logStream) {
    // Parse mc mirror output for progress information AND log detailed transfer info
    const lines = output.split('\n');
    let hasUpdate = false;
    
    lines.forEach(line => {
      const trimmedLine = line.trim();
      if (!trimmedLine) return;
      
      console.log('Parsing line:', trimmedLine);

      // Try to parse JSON output first (mc mirror --json)
      try {
        const data = JSON.parse(trimmedLine);
        if (data.status === 'success' && data.target) {
          // File successfully transferred
          migration.stats.transferredObjects++;
          if (data.size) {
            migration.stats.transferredSize += data.size;
          }
          hasUpdate = true;
          
          // Enhanced logging: Log detailed file transfer information
          const timestamp = new Date().toISOString();
          const sizeStr = data.size ? this.formatBytes(data.size) : 'unknown size';
          const transferMsg = `[${timestamp}] TRANSFERRED: ${data.target} (${sizeStr})`;
          console.log(`File transferred: ${data.target} (${data.size || 0} bytes)`);
          logStream.write(`${transferMsg}\n`);
          
        } else if (data.status === 'error') {
          // Handle error message properly whether it's string or object
          let errorMessage = 'Unknown error';
          if (data.error) {
            if (typeof data.error === 'string') {
              errorMessage = data.error;
            } else if (typeof data.error === 'object') {
              errorMessage = data.error.message || data.error.cause?.message || JSON.stringify(data.error);
            }
          }
          
          const errorMsg = `Transfer error: ${errorMessage}`;
          migration.errors.push(errorMsg);
          
          // Enhanced logging: Log transfer errors
          const timestamp = new Date().toISOString();
          const transferError = `[${timestamp}] ERROR: ${data.target || 'unknown file'} - ${errorMessage}`;
          logStream.write(`${transferError}\n`);
          hasUpdate = true;
        } else if (data.status === 'success' && (data.total !== undefined || data.transferred !== undefined)) {
          // This is a summary JSON output from mc mirror --json --summary
          if (data.total !== undefined) {
            migration.stats.totalSize = data.total;
          }
          if (data.transferred !== undefined) {
            migration.stats.transferredSize = data.transferred;
          }
          if (data.speed !== undefined) {
            migration.stats.speed = data.speed;
          }
          
          // Enhanced logging: Log migration summary
          const timestamp = new Date().toISOString();
          let summaryMsg = `[${timestamp}] MIGRATION SUMMARY: `;
          
          if (data.total !== undefined) summaryMsg += `Total: ${this.formatBytes(data.total || 0)}, `;
          if (data.transferred !== undefined) summaryMsg += `Transferred: ${this.formatBytes(data.transferred || 0)}, `;
          if (data.speed !== undefined) summaryMsg += `Speed: ${this.formatBytes(data.speed || 0)}/s, `;
          if (data.duration !== undefined) summaryMsg += `Duration: ${(data.duration / 1000000000).toFixed(2)}s`;
          
          logStream.write(`${summaryMsg}\n`);
          hasUpdate = true;
          
        } else if (data.status === 'complete' || data.type === 'summary') {
          // Enhanced logging: Log other summary types
          const timestamp = new Date().toISOString();
          let summaryMsg = `[${timestamp}] SUMMARY: `;
          
          if (data.total !== undefined) summaryMsg += `Total: ${this.formatBytes(data.total || 0)}, `;
          if (data.transferred !== undefined) summaryMsg += `Transferred: ${this.formatBytes(data.transferred || 0)}, `;
          if (data.speed !== undefined) summaryMsg += `Speed: ${this.formatBytes(data.speed || 0)}/s, `;
          if (data.duration !== undefined) summaryMsg += `Duration: ${(data.duration / 1000000000).toFixed(2)}s`;
          
          logStream.write(`${summaryMsg}\n`);
        }
        return; // Successfully parsed JSON, skip text parsing
      } catch (e) {
        // Not JSON, continue with text parsing
      }
      
      // Parse summary output patterns
      if (trimmedLine.includes('Total:') && trimmedLine.includes('Objects:')) {
        // Format: "Total: 1.2 GB, Objects: 150"
        const objectsMatch = trimmedLine.match(/Objects:\s*(\d+)/);
        const sizeMatch = trimmedLine.match(/Total:\s*([\d.]+)\s*([KMGT]?B)/);
        
        if (objectsMatch) {
          migration.stats.totalObjects = parseInt(objectsMatch[1]);
          console.log(`Total objects detected: ${migration.stats.totalObjects}`);
          
          // Enhanced logging: Log detected totals
          const timestamp = new Date().toISOString();
          logStream.write(`[${timestamp}] DETECTED: ${migration.stats.totalObjects} total objects\n`);
          hasUpdate = true;
        }
        
        if (sizeMatch) {
          const size = parseFloat(sizeMatch[1]);
          const unit = sizeMatch[2];
          const bytes = this.convertToBytes(size, unit);
          migration.stats.totalSize = bytes;
          console.log(`Total size detected: ${bytes} bytes (${size} ${unit})`);
          
          // Enhanced logging: Log detected size
          const timestamp = new Date().toISOString();
          logStream.write(`[${timestamp}] DETECTED: ${this.formatBytes(bytes)} total size\n`);
          hasUpdate = true;
        }
      }

      // Parse transferred information  
      if (trimmedLine.includes('Transferred:') && trimmedLine.includes('Objects:')) {
        // Format: "Transferred: 800 MB, Objects: 120"
        const objectsMatch = trimmedLine.match(/Objects:\s*(\d+)/);
        const sizeMatch = trimmedLine.match(/Transferred:\s*([\d.]+)\s*([KMGT]?B)/);
        
        if (objectsMatch) {
          migration.stats.transferredObjects = parseInt(objectsMatch[1]);
          hasUpdate = true;
        }
        
        if (sizeMatch) {
          const size = parseFloat(sizeMatch[1]);
          const unit = sizeMatch[2];
          const bytes = this.convertToBytes(size, unit);
          migration.stats.transferredSize = bytes;
          hasUpdate = true;
        }
        
        // Enhanced logging: Log transfer progress
        const timestamp = new Date().toISOString();
        logStream.write(`[${timestamp}] PROGRESS: ${migration.stats.transferredObjects}/${migration.stats.totalObjects || '?'} objects, ${this.formatBytes(migration.stats.transferredSize)} transferred\n`);
      }

      // Parse speed information
      const speedMatch = trimmedLine.match(/([\d.]+)\s*([KMGT]?B)\/s/);
      if (speedMatch) {
        const speed = parseFloat(speedMatch[1]);
        const unit = speedMatch[2];
        const bytesPerSecond = this.convertToBytes(speed, unit);
        migration.stats.speed = bytesPerSecond;
        console.log(`Speed detected: ${bytesPerSecond} bytes/s (${speed} ${unit}/s)`);
        
        // Enhanced logging: Log current speed
        const timestamp = new Date().toISOString();
        logStream.write(`[${timestamp}] SPEED: ${this.formatBytes(bytesPerSecond)}/s\n`);
        hasUpdate = true;
      }

      // Legacy file transfer detection (fallback for older mc versions)
      if (trimmedLine.includes('->') || 
          trimmedLine.includes('copied') || 
          trimmedLine.includes('COPY') ||
          trimmedLine.includes('PUT') ||
          trimmedLine.match(/\.(txt|jpg|png|pdf|zip|doc|xlsx):/)) {
        migration.stats.transferredObjects++;
        console.log(`Legacy transfer detected: object ${migration.stats.transferredObjects}`);
        
        // Enhanced logging: Log legacy transfer detection
        const timestamp = new Date().toISOString();
        logStream.write(`[${timestamp}] TRANSFER: Object ${migration.stats.transferredObjects} (detected from: ${trimmedLine.substring(0, 100)}...)\n`);
        hasUpdate = true;
      }

      // Calculate progress
      if (migration.stats.totalObjects > 0) {
        migration.progress = Math.min(95, (migration.stats.transferredObjects / migration.stats.totalObjects) * 100);
      } else if (migration.stats.transferredObjects > 0) {
        migration.progress = Math.min(95, Math.max(migration.progress, 25)); // At least 25% if transferring
      } else if (trimmedLine.length > 0) {
        migration.progress = Math.max(migration.progress, 5); // At least 5% if we have output
      }

      if (hasUpdate) {
        console.log(`Stats update: ${migration.stats.transferredObjects}/${migration.stats.totalObjects || 'unknown'} objects, ${migration.stats.transferredSize} bytes transferred, ${migration.stats.speed} B/s (${migration.progress.toFixed(1)}%)`);
      }
    });

    if (hasUpdate) {
      this.broadcastMigrationUpdate(migration);
    }
  }

  // Keep the original parseProgress method for backward compatibility (used by reconciliation)
  parseProgress(migration, output) {
    this.parseAndLogProgress(migration, output, { write: () => {} }); // No-op log stream
  }

  // Helper method to convert size units to bytes
  convertToBytes(size, unit) {
    const units = {
      'B': 1,
      'KB': 1024,
      'MB': 1024 * 1024,
      'GB': 1024 * 1024 * 1024,
      'TB': 1024 * 1024 * 1024 * 1024,
      'KiB': 1024,
      'MiB': 1024 * 1024,
      'GiB': 1024 * 1024 * 1024,
      'TiB': 1024 * 1024 * 1024 * 1024
    };
    return Math.round(size * (units[unit] || 1));
  }

  // Helper method to format bytes as human readable string
  formatBytes(bytes) {
    if (bytes === 0) return '0 B';
    
    const k = 1024;
    const sizes = ['B', 'KB', 'MB', 'GB', 'TB'];
    const i = Math.floor(Math.log(bytes) / Math.log(k));
    
    return parseFloat((bytes / Math.pow(k, i)).toFixed(2)) + ' ' + sizes[i];
  }

  async startReconciliation(migration) {
    migration.status = 'reconciling';
    migration.reconciliation = {
      status: 'running',
      startTime: new Date().toISOString(),
      differences: []
    };

    this.broadcastMigrationUpdate(migration);

    // Log reconciliation start
    if (migration.logFile) {
      try {
        const logStream = fs.createWriteStream(migration.logFile, { flags: 'a' });
        const timestamp = new Date().toISOString();
        logStream.write(`\n==========================================\n`);
        logStream.write(`DATA RECONCILIATION STARTED\n`);
        logStream.write(`==========================================\n`);
        logStream.write(`Migration ID: ${migration.id}\n`);
        logStream.write(`Started at: ${timestamp}\n`);
        logStream.write(`Source: ${migration.config.source}\n`);
        logStream.write(`Destination: ${migration.config.destination}\n`);
        logStream.write(`==========================================\n\n`);
        logStream.end();
      } catch (error) {
        console.warn('Could not write reconciliation start to log file:', error.message);
      }
    }

    try {
      // Estimate migration size to determine reconciliation strategy
      const estimatedSize = await this.estimateMigrationSize(migration.config.source);
      const isLargeScale = estimatedSize.estimatedObjects > LARGE_SCALE_THRESHOLD;

      console.log(`🔍 Migration size estimate: ${estimatedSize.estimatedObjects} objects, ${this.formatBytes(estimatedSize.estimatedSize)}`);
      console.log(`📊 Using ${isLargeScale ? 'LARGE-SCALE' : 'TRADITIONAL'} reconciliation strategy`);

      let reconciliationResult;
      
      if (isLargeScale) {
        // Use new streaming reconciliation for large migrations
        console.log(`🚀 Starting large-scale streaming reconciliation for ${estimatedSize.estimatedObjects} objects`);
        
        // Setup progress monitoring
        const onProgress = (progressData) => {
          if (progressData.migrationId === migration.id) {
            // Add to the running totals, which the service still needs.
            Object.assign(migration.reconciliation.progress, progressData);
            this.broadcastMigrationUpdate(migration);
          }
        };
        streamingReconciliation.on('reconciliation:progress', onProgress);

        // Start streaming reconciliation
        try {
          reconciliationResult = await streamingReconciliation.startLargeScaleReconciliation(migration, {
            chunkSize: Math.min(10000, Math.max(1000, Math.floor(estimatedSize.estimatedObjects / 100))),
            maxConcurrentChunks: 4,
            enableCheckpoints: true,
            skipContentVerification: estimatedSize.estimatedObjects > 1000000 // Skip for 1M+ objects
          });
        } finally {
          streamingReconciliation.off('reconciliation:progress', onProgress);
        }

        // Convert streaming results to legacy format for compatibility
        if (reconciliationResult && reconciliationResult.report) {
          const { report, stats, sourceStats, destStats } = reconciliationResult;
          reconciliationResult = {
            differences: migration.reconciliation.differences || [],
            sourceStats,
            destStats,
            summary: {
              objectCountMatch: sourceStats.objectCount === destStats.objectCount,
              totalSizeMatch: sourceStats.totalSize === destStats.totalSize,
              differencesFound: report.summary.totalDifferences > 0
            },
            // Exact numbers: the list of differences can be shortened.
            counts: {
              total: report.summary.totalDifferences,
              missing: stats.missingInDestination,
              extra: stats.missingInSource,
              size: stats.sizeMismatches
            }
          };
        }
      } else {
        // Use traditional reconciliation for smaller migrations
        console.log(`🔄 Using traditional reconciliation for ${estimatedSize.estimatedObjects} objects`);
        reconciliationResult = await this.performReconciliation(migration.config.source, migration.config.destination);
      }

      // The streaming service reports failure in its result instead of throwing.
      if (reconciliationResult.status === 'failed') {
        throw new Error(reconciliationResult.error || 'Large-scale reconciliation failed');
      }
      
      migration.reconciliation.status = 'completed';
      migration.reconciliation.endTime = new Date().toISOString();
      
      // Properly structure the reconciliation data
      migration.reconciliation.differences = reconciliationResult.differences || [];
      migration.reconciliation.sourceStats = reconciliationResult.sourceStats;
      migration.reconciliation.destStats = reconciliationResult.destStats;
      migration.reconciliation.summary = reconciliationResult.summary;
      
      console.log(`Reconciliation result summary:`, {
        differencesCount: reconciliationResult.differences?.length || 0,
        sourceStats: reconciliationResult.sourceStats,
        destStats: reconciliationResult.destStats,
        differences: reconciliationResult.differences?.map(d => ({
          path: d.path,
          status: d.status,
          sourceSize: d.sourceSize,
          targetSize: d.targetSize
        }))
      });
      
      // Categorize differences for better display
      migration.reconciliation.missingFiles = [];
      migration.reconciliation.extraFiles = [];
      migration.reconciliation.sizeDifferences = [];
      
      // compareDirectories uses "unknown" paths for output it could not read. The
      // large-scale listing has real object names only, and any name is allowed.
      const isPlaceholder = (diff) => !isLargeScale &&
        (diff.path === 'unknown' || diff.path.startsWith('unknown-'));

      reconciliationResult.differences.forEach(diff => {
        // Skip invalid differences with unknown paths
        if (diff.path && isPlaceholder(diff)) {
          return;
        }
        
        switch (diff.status) {
          case 'missing':
            migration.reconciliation.missingFiles.push(diff);
            break;
          case 'extra':
            migration.reconciliation.extraFiles.push(diff);
            break;
          case 'size-differs':
          case 'newer':
          case 'older':
            migration.reconciliation.sizeDifferences.push(diff);
            break;
          case 'success':
            // Files that exist in both but might have differences - check sizes
            if (diff.sourceSize !== diff.targetSize) {
              migration.reconciliation.sizeDifferences.push(diff);
            }
            break;
          default:
            // Keep other differences for debugging
            console.log(`Unknown difference status: ${diff.status}`, diff);
            break;
        }
      });
      
      // Count meaningful differences (exclude unknown/invalid ones)
      const meaningfulDifferences = reconciliationResult.differences.filter(diff => 
        diff.path && 
        !isPlaceholder(diff) &&
        (diff.status === 'missing' || diff.status === 'extra' || 
         diff.status === 'newer' || diff.status === 'older' || 
         diff.status === 'size-differs' || diff.status === 'differs' ||
         (diff.status === 'success' && diff.sourceSize !== diff.targetSize))
      );
      
      const counts = reconciliationResult.counts || {
        total: reconciliationResult.differences.length,
        missing: migration.reconciliation.missingFiles.length,
        extra: migration.reconciliation.extraFiles.length,
        size: migration.reconciliation.sizeDifferences.length
      };
      const totalMeaningfulDifferences = reconciliationResult.counts ? counts.total : meaningfulDifferences.length;
      console.log(`Total differences found: ${counts.total}, meaningful: ${totalMeaningfulDifferences}`);
      
      migration.status = totalMeaningfulDifferences === 0 ? 'verified' : 'completed_with_differences';
      
      // Update final statistics from reconciliation
      if (reconciliationResult.sourceStats && migration.stats.totalObjects === 0) {
        migration.stats.totalObjects = reconciliationResult.sourceStats.objectCount;
        migration.stats.totalSize = reconciliationResult.sourceStats.totalSize;
        console.log(`Updated total stats from reconciliation: ${migration.stats.totalObjects} objects, ${migration.stats.totalSize} bytes`);
      }
      
      if (reconciliationResult.destStats && migration.stats.transferredObjects === 0) {
        migration.stats.transferredObjects = reconciliationResult.destStats.objectCount;
        migration.stats.transferredSize = reconciliationResult.destStats.totalSize;
        console.log(`Updated transferred stats from reconciliation: ${migration.stats.transferredObjects} objects, ${migration.stats.transferredSize} bytes`);
      }
      
      console.log(`Reconciliation completed: ${counts.total} differences found, ${totalMeaningfulDifferences} meaningful`);
      console.log(`Missing: ${counts.missing}, Extra: ${counts.extra}, Size: ${counts.size}`);
      
      // Log reconciliation completion
      if (migration.logFile) {
        try {
          const logStream = fs.createWriteStream(migration.logFile, { flags: 'a' });
          const timestamp = new Date().toISOString();
          logStream.write(`\n==========================================\n`);
          logStream.write(`DATA RECONCILIATION COMPLETED\n`);
          logStream.write(`==========================================\n`);
          logStream.write(`Migration ID: ${migration.id}\n`);
          logStream.write(`Completed at: ${timestamp}\n`);
          logStream.write(`Status: ${migration.status}\n`);
          logStream.write(`Total differences found: ${counts.total}, meaningful: ${totalMeaningfulDifferences}\n\n`);
          
          if (totalMeaningfulDifferences > 0) {
            logStream.write(`DIFFERENCE BREAKDOWN:\n`);
            logStream.write(`  - Missing files (in destination): ${counts.missing}\n`);
            logStream.write(`  - Extra files (only in destination): ${counts.extra}\n`);
            logStream.write(`  - Size differences: ${counts.size}\n\n`);
            
            if (migration.reconciliation.differencesTruncated) {
              logStream.write(`Only the first ${streamingReconciliation.MAX_LISTED_PER_KIND} of each kind are listed below.\n\n`);
            }

            // Log detailed differences with full path information
            if (migration.reconciliation.missingFiles.length > 0) {
              logStream.write(`MISSING FILES (present in source but not in destination):\n`);
              migration.reconciliation.missingFiles.forEach((diff, index) => {
                logStream.write(`  ${index + 1}. ${diff.path || diff.key || 'unknown'}\n`);
                if (diff.sourceUrl) {
                  logStream.write(`      Source: ${diff.sourceUrl}\n`);
                }
              });
              logStream.write(`\n`);
            }
            
            if (migration.reconciliation.extraFiles.length > 0) {
              logStream.write(`EXTRA FILES (present in destination but not in source):\n`);
              migration.reconciliation.extraFiles.forEach((diff, index) => {
                logStream.write(`  ${index + 1}. ${diff.path || diff.key || 'unknown'}\n`);
                if (diff.targetUrl) {
                  logStream.write(`      Destination: ${diff.targetUrl}\n`);
                }
              });
              logStream.write(`\n`);
            }
            
            if (migration.reconciliation.sizeDifferences.length > 0) {
              logStream.write(`SIZE DIFFERENCES:\n`);
              migration.reconciliation.sizeDifferences.forEach((diff, index) => {
                logStream.write(`  ${index + 1}. ${diff.path || diff.key || 'unknown'}\n`);
                logStream.write(`      Source size: ${this.formatBytes(diff.sourceSize || 0)}\n`);
                logStream.write(`      Destination size: ${this.formatBytes(diff.targetSize || 0)}\n`);
                if (diff.sourceUrl && diff.targetUrl) {
                  logStream.write(`      Source: ${diff.sourceUrl}\n`);
                  logStream.write(`      Destination: ${diff.targetUrl}\n`);
                }
              });
              logStream.write(`\n`);
            }
          } else {
            logStream.write(`PERFECT MATCH: All files transferred successfully with no differences!\n\n`);
          }
          
          logStream.write(`FINAL BUCKET STATISTICS:\n`);
          if (reconciliationResult.sourceStats) {
            logStream.write(`  Source: ${reconciliationResult.sourceStats.objectCount} objects, ${this.formatBytes(reconciliationResult.sourceStats.totalSize)}\n`);
          }
          if (reconciliationResult.destStats) {
            logStream.write(`  Destination: ${reconciliationResult.destStats.objectCount} objects, ${this.formatBytes(reconciliationResult.destStats.totalSize)}\n`);
          }
          logStream.write(`==========================================\n`);
          logStream.end();
        } catch (error) {
          console.warn('Could not write reconciliation completion to log file:', error.message);
        }
      }
      
    } catch (error) {
      migration.status = 'failed';
      migration.reconciliation.status = 'failed';
      migration.reconciliation.error = error.message;
      migration.reconciliation.endTime = new Date().toISOString();
      migration.errors.push(`Reconciliation failed: ${error.message}`);

      if (migration.logFile) {
        try {
          await fs.appendFile(migration.logFile, [
            '',
            '==========================================',
            'DATA RECONCILIATION FAILED',
            '==========================================',
            `Migration ID: ${migration.id}`,
            `Failed at: ${migration.reconciliation.endTime}`,
            `Error: ${error.message}`,
            '==========================================',
            ''
          ].join('\n'));
        } catch (logError) {
          console.warn('Could not write reconciliation failure to log file:', logError.message);
        }
      }
    }

    this.broadcastMigrationUpdate(migration);
  }

  async performReconciliation(source, destination) {
    console.log(`Starting reconciliation: ${source} ↔ ${destination}`);
    
    try {
      // Get bucket statistics for both source and destination
      const [sourceStats, destStats, differences] = await Promise.all([
        this.getBucketStats(source),
        this.getBucketStats(destination),
        this.compareDirectories(source, destination)
      ]);

      console.log(`Source stats: ${sourceStats.objectCount} objects, ${sourceStats.totalSize} bytes`);
      console.log(`Dest stats: ${destStats.objectCount} objects, ${destStats.totalSize} bytes`);
      console.log(`Found ${differences.length} differences`);
      
      if (differences.length > 0) {
        console.log('Differences:', differences.map(d => `${d.path} (${d.status})`).join(', '));
      }

      return {
        differences,
        sourceStats,
        destStats,
        summary: {
          objectCountMatch: sourceStats.objectCount === destStats.objectCount,
          totalSizeMatch: sourceStats.totalSize === destStats.totalSize,
          differencesFound: differences.length > 0
        }
      };
    } catch (error) {
      console.error(`Reconciliation failed for ${source} ↔ ${destination}:`, error);
      throw error;
    }
  }

  async getBucketStats(bucketPath) {
    return new Promise((resolve, reject) => {
      // Use mc ls --recursive to get actual file count, not directory count
      const args = ['ls', assertS3Path(bucketPath), '--recursive', '--json'];
      console.log(`Getting bucket stats: ${describeCommand(args)}`);

      this.runMc(args, { maxBuffer: LISTING_MAX_BUFFER }, (error, stdout, stderr) => {
        // An empty bucket gives no output and exit code 0, so any error is real.
        const mcError = findMcError(stdout);
        if (error || mcError) {
          const reason = mcError || (stderr && stderr.trim()) || error.message;
          console.error(`Listing ${bucketPath} failed: ${reason}`);
          reject(new Error(`Listing ${bucketPath} failed: ${reason}`));
          return;
        }

        try {
          if (!stdout || stdout.trim() === '') {
            console.log(`Empty bucket: ${bucketPath}`);
            resolve({ objectCount: 0, totalSize: 0 });
            return;
          }

          const lines = stdout.trim().split('\n').filter(line => line.trim());
          let totalSize = 0;
          let objectCount = 0;

          // console.log(`Processing ${lines.length} lines for ${bucketPath}`);

          lines.forEach((line, index) => {
            try {
              const data = JSON.parse(line);
                              // Only count actual files (not directories)
                if (data.type === 'file' || (data.size !== undefined && data.size > 0)) {
                  totalSize += data.size || 0;
                  objectCount++;
                }
            } catch (e) {
              console.warn(`Skipping invalid JSON line in bucket stats: ${line}`);
            }
          });

          console.log(`Final stats for ${bucketPath}: ${objectCount} files, ${totalSize} bytes`);
          resolve({ objectCount, totalSize });
        } catch (error) {
          console.error(`Parse error in getBucketStats:`, error);
          reject(error);
        }
      });
    });
  }

  // Convert HTTPS URL back to alias format for mc commands
  convertUrlToAlias(url) {
    if (!url || !url.startsWith('https://')) {
      return url; // Already in alias format or empty
    }
    
    // Extract the important parts from URL
    // Example: https://s3.ap-southeast-1.amazonaws.com/awstargetbucket502/diff.txt
    // Should become: target-aws/awstargetbucket502/diff.txt
    
    try {
      const urlObj = new URL(url);
      const pathParts = urlObj.pathname.substring(1).split('/'); // Remove leading slash and split
      const bucketName = pathParts[0];
      const filePath = pathParts.slice(1).join('/');
      
      // Try to match with known aliases based on bucket name
      // This is a simple heuristic - you might need to adjust based on your alias naming
      if (bucketName.includes('source') || bucketName.includes('Source')) {
        return `source-aws/${bucketName}/${filePath}`;
      } else if (bucketName.includes('target') || bucketName.includes('Target')) {
        return `target-aws/${bucketName}/${filePath}`;
      } else {
        // Fallback: try to guess based on common patterns
        // If URL contains amazonaws.com, likely AWS S3
        if (urlObj.hostname.includes('amazonaws.com')) {
          // Try both source-aws and target-aws, we'll handle errors gracefully
          return `target-aws/${bucketName}/${filePath}`;
        }
      }
    } catch (error) {
      console.warn(`Failed to parse URL: ${url}`, error.message);
    }
    
    return url; // Return original if conversion fails
  }

  async getFileSizeFromUrl(fileUrl) {
    return limitSizeLookups(() => new Promise((resolve, reject) => {
      // Convert HTTPS URL to alias format
      const aliasPath = this.convertUrlToAlias(fileUrl);
      console.log(`Converting URL: ${fileUrl} -> ${aliasPath}`);
      
      // Try mc ls first (more reliable), then fall back to mc stat
      if (!aliasPath || aliasPath.startsWith('-')) {
        resolve(0);
        return;
      }
      const lsArgs = ['ls', aliasPath, '--json'];
      console.log(`Getting file size with command: ${describeCommand(lsArgs)}`);

      this.runMc(lsArgs, { timeout: 10000 }, (error, stdout, stderr) => {
        if (!error && stdout && stdout.trim()) {
          try {
            const lines = stdout.trim().split('\n');
            for (const line of lines) {
              if (line.trim()) {
                const fileInfo = JSON.parse(line);
                if (fileInfo.size !== undefined) {
                  console.log(`Extracted size via mc ls for ${aliasPath}: ${fileInfo.size} bytes`);
                  resolve(fileInfo.size);
                  return;
                }
              }
            }
          } catch (parseError) {
            console.warn(`Failed to parse mc ls output for ${aliasPath}:`, parseError.message);
          }
        }
        
        // Fallback to mc stat
        const statArgs = ['stat', aliasPath, '--json'];
        console.log(`Fallback to mc stat: ${describeCommand(statArgs)}`);

        this.runMc(statArgs, { timeout: 10000 }, (statError, statStdout, statStderr) => {
          if (statError) {
            console.warn(`Both mc ls and mc stat failed for ${aliasPath}:`, statError.message);
            if (statStderr) console.warn(`Stderr: ${statStderr}`);
            
            // Try the source-aws alias as fallback if target-aws failed
            if (aliasPath.startsWith('target-aws/')) {
              const sourceAlias = aliasPath.replace('target-aws/', 'source-aws/');
              console.log(`Trying source alias fallback: ${sourceAlias}`);
              
              this.runMc(['stat', sourceAlias, '--json'], { timeout: 10000 }, (fbError, fbStdout, fbStderr) => {
                if (!fbError && fbStdout) {
                  try {
                    const statInfo = JSON.parse(fbStdout.trim());
                    const size = statInfo.size || 0;
                    console.log(`Extracted size via source fallback for ${sourceAlias}: ${size} bytes`);
                    resolve(size);
                    return;
                  } catch (parseError) {
                    console.warn(`Fallback parse failed:`, parseError.message);
                  }
                }
                console.warn(`All attempts failed for ${fileUrl}`);
                resolve(0);
              });
            } else {
              resolve(0);
            }
            return;
          }
          
          console.log(`mc stat output for ${aliasPath}:`, statStdout);
          
          try {
            if (!statStdout || statStdout.trim() === '') {
              console.warn(`Empty output from mc stat for ${aliasPath}`);
              resolve(0);
              return;
            }
            
            const statInfo = JSON.parse(statStdout.trim());
            const size = statInfo.size || 0;
            console.log(`Extracted size via mc stat for ${aliasPath}: ${size} bytes`);
            resolve(size);
          } catch (parseError) {
            console.warn(`Failed to parse stat output for ${aliasPath}:`, parseError.message);
            console.warn(`Raw output was:`, statStdout);
            resolve(0);
          }
        });
      });
    }));
  }

  async updateReconciliationSizes(migrationId) {
    console.log(`Updating reconciliation sizes for migration: ${migrationId}`);
    
    try {
      // Get migration from database
      const migration = database.getMigration(migrationId);
      if (!migration || !migration.reconciliation || !migration.reconciliation.differences) {
        console.warn(`No reconciliation data found for migration ${migrationId}`);
        return null;
      }

      // Update sizes that are still missing. Calling this again continues with the rest.
      const updatedDifferences = migration.reconciliation.differences;
      const withoutSizes = updatedDifferences.filter((diff) =>
        (diff.sourceUrl && diff.sourceSize === 0) || (diff.targetUrl && diff.targetSize === 0));
      await Promise.all(
        withoutSizes.slice(0, MAX_SIZED_DIFFERENCES).map(async (diff) => {
          try {
            // Get source file size if URL exists
            if (diff.sourceUrl && diff.sourceSize === 0) {
              const sourceSize = await this.getFileSizeFromUrl(diff.sourceUrl);
              diff.sourceSize = sourceSize;
              console.log(`Updated source size for ${diff.path}: ${sourceSize} bytes`);
            }
            
            // Get target file size if URL exists
            if (diff.targetUrl && diff.targetSize === 0) {
              const targetSize = await this.getFileSizeFromUrl(diff.targetUrl);
              diff.targetSize = targetSize;
              console.log(`Updated target size for ${diff.path}: ${targetSize} bytes`);
            }
          } catch (error) {
            console.warn(`Failed to update sizes for ${diff.path}:`, error.message);
          }
        })
      );
      
      // Re-categorize with updated sizes
      migration.reconciliation.missingFiles = [];
      migration.reconciliation.extraFiles = [];
      migration.reconciliation.sizeDifferences = [];
      
      updatedDifferences.forEach(diff => {
        if (diff.path && diff.path.startsWith('unknown-')) {
          return;
        }
        
        switch (diff.status) {
          case 'missing':
            migration.reconciliation.missingFiles.push(diff);
            break;
          case 'extra':
            migration.reconciliation.extraFiles.push(diff);
            break;
          case 'size-differs':
          case 'newer':
          case 'older':
            migration.reconciliation.sizeDifferences.push(diff);
            break;
          case 'success':
            if (diff.sourceSize !== diff.targetSize) {
              migration.reconciliation.sizeDifferences.push(diff);
            }
            break;
        }
      });

      // Save updated migration to database
      database.updateMigration(migrationId, migration);
      
      // Broadcast the update
      this.broadcastMigrationUpdate(migration);
      
      console.log(`Successfully updated reconciliation sizes for migration ${migrationId}`);
      return migration;
      
    } catch (error) {
      console.error(`Error updating reconciliation sizes for ${migrationId}:`, error);
      return null;
    }
  }

  async compareDirectories(source, destination) {
    return new Promise((resolve, reject) => {
      const args = ['diff', assertS3Path(source, 'Source'), assertS3Path(destination, 'Destination'), '--json'];
      console.log(`Comparing directories: ${describeCommand(args)}`);

      this.runMc(args, { maxBuffer: LISTING_MAX_BUFFER }, (error, stdout, stderr) => {
        console.log(`mc diff output - Error: ${!!error}, Stdout length: ${stdout?.length || 0}, Stderr: ${stderr}`);
        
        const fail = (reason) => {
          console.error(`Directory comparison failed: ${reason}`);
          reject(new Error(`Directory comparison failed: ${reason}`));
        };

        // Exit code 1 is normal when differences are found. Any other error, or an
        // error line in the output, means the comparison is incomplete.
        const mcError = findMcError(stdout);
        const failureReason = mcError || (stderr && stderr.trim()) || error?.message;
        if (mcError || (error && error.code !== 1)) {
          fail(failureReason);
          return;
        }

        try {
          if (!error && (!stdout || stdout.trim() === '')) {
            console.log('No differences found (empty output)');
            resolve([]);
            return;
          }

          const lines = stdout.trim().split('\n').filter(line => line.trim());
          const differences = [];

          console.log(`Processing ${lines.length} output lines`);
          
          lines.forEach((line, index) => {
            try {
              const data = JSON.parse(line);
              console.log(`Line ${index + 1}:`, data);
              
              if (data.status && data.status !== 'same') {
                // mc diff uses 'first' and 'second' fields for URLs
                const sourceUrl = data.first || '';
                const targetUrl = data.second || '';
                
                // Determine the type of difference and extract file path
                let filePath = '';
                let diffType = data.status;
                
                // First, check URL presence to determine basic type
                if (sourceUrl && !targetUrl) {
                   // File exists in source but not in destination (missing from dest)
                   diffType = 'missing';
                   filePath = sourceUrl.split('/').pop() || 'unknown';
                 } else if (!sourceUrl && targetUrl) {
                   // File exists in destination but not in source (extra in dest)
                   diffType = 'extra';
                   filePath = targetUrl.split('/').pop() || 'unknown';
                 } else if (sourceUrl && targetUrl) {
                   // File exists in both but has differences
                   // Use diff codes to determine exact type of difference
                   switch (data.diff) {
                     case 1:
                       diffType = 'newer';
                       break;
                     case 2:
                       diffType = 'older';
                       break;
                     case 4:
                       diffType = 'size-differs';
                       break;
                     case 6:
                       // Special case: diff code 6 can mean various things
                       diffType = 'differs';
                       break;
                     default:
                       diffType = 'differs';
                   }
                   filePath = sourceUrl.split('/').pop() || targetUrl.split('/').pop() || 'unknown';
                 } else {
                   // Handle edge case where mc diff reports status but no clear URLs
                   // Use diff code to determine type
                   switch (data.diff) {
                     case 6:
                       // This often means file missing in source but exists in dest
                       diffType = 'extra';
                       // Try to extract filename from any available data
                       filePath = 'unknown-diff-6';
                       break;
                     default:
                       diffType = data.status || 'unknown';
                       filePath = 'unknown-diff-' + (data.diff || 'none');
                   }
                 }
                
                // Only add valid differences with proper paths
                if (filePath && filePath !== 'unknown' && !filePath.startsWith('unknown-')) {
                  const diff = {
                    path: filePath,
                    status: diffType,
                    sourceSize: data.sourceSize || 0,
                    targetSize: data.targetSize || 0,
                    sourceUrl: sourceUrl,
                    targetUrl: targetUrl,
                    diffCode: data.diff
                  };
                  differences.push(diff);
                  console.log(`Added difference:`, diff);
                } else {
                  console.log(`Skipped invalid difference with path: ${filePath}`, data);
                }
              }
            } catch (e) {
              console.warn(`Skipping invalid JSON line ${index + 1}: ${line}`);
            }
          });

          console.log(`Found ${differences.length} valid differences`);

          // Exit code 1 without a single difference is a failure, not a match.
          if (error && differences.length === 0) {
            fail(failureReason);
            return;
          }
          
          // Fetch actual file sizes for the differences
          if (differences.length > MAX_SIZED_DIFFERENCES) {
            console.warn(`Looking up sizes for the first ${MAX_SIZED_DIFFERENCES} of ${differences.length} differences`);
          }
          Promise.all(differences.slice(0, MAX_SIZED_DIFFERENCES).map(async (diff) => {
            try {
              // Get source file size if URL exists
              if (diff.sourceUrl) {
                const sourceSize = await this.getFileSizeFromUrl(diff.sourceUrl);
                diff.sourceSize = sourceSize;
              }
              
              // Get target file size if URL exists
              if (diff.targetUrl) {
                const targetSize = await this.getFileSizeFromUrl(diff.targetUrl);
                diff.targetSize = targetSize;
              }
              
              console.log(`Updated sizes for ${diff.path}: source=${diff.sourceSize}, target=${diff.targetSize}`);
            } catch (error) {
              console.warn(`Failed to get file sizes for ${diff.path}:`, error.message);
            }
          })).then(() => {
            resolve(differences);
          }).catch(error => {
            console.warn('Error fetching file sizes, returning differences without sizes:', error.message);
            resolve(differences);
          });
        } catch (parseError) {
          fail(parseError.message);
        }
      });
    });
  }

  broadcastMigrationUpdate(migration) {
    // Update migration in database
    try {
      database.updateMigration(migration.id, {
        status: migration.status,
        progress: migration.progress,
        endTime: migration.endTime,
        stats: migration.stats,
        errors: migration.errors,
        reconciliation: migration.reconciliation
      });
    } catch (error) {
      console.error('Failed to update migration in database:', error);
    }
    
    const updateData = {
      id: migration.id,
      status: migration.status,
      progress: migration.progress,
      stats: migration.stats,
      errors: migration.errors,
      reconciliation: migration.reconciliation,
      startTime: migration.startTime,
      endTime: migration.endTime,
      config: migration.config,
      duration: migration.endTime ? 
        (new Date(migration.endTime).getTime() - new Date(migration.startTime).getTime()) / 1000 : 
        (new Date().getTime() - new Date(migration.startTime).getTime()) / 1000
    };
    
    // Broadcast via WebSocket
    broadcast({
      type: 'migration_update',
      data: updateData
    }, 'migrations');
    
    // Also broadcast to SSE clients
    this.broadcastToSSE(updateData);
  }

  broadcastToSSE(migration) {
    if (global.sseClients) {
      global.sseClients.forEach((client, clientId) => {
        try {
          if (client.onMigrationUpdate) {
            client.onMigrationUpdate(migration);
          }
        } catch (error) {
          console.error(`Error sending SSE update to ${clientId}:`, error);
          global.sseClients.delete(clientId);
        }
      });
    }
  }

  async getMigrationLogs(migrationId) {
    console.log(`Getting logs for migration: ${migrationId}`);
    
    // Get migration info
    const migration = this.activeMigrations.get(migrationId) || database.getMigration(migrationId);
    if (!migration) {
      throw new Error('Migration not found');
    }

    let logs = '';

    // 1. First try to get migration logs from database or file
    try {
      const dbLogs = database.getMigrationLogs(migrationId);
      if (dbLogs && dbLogs.trim()) {
        logs = dbLogs;
      } else if (migration.logFile) {
        logs = await fs.readFile(migration.logFile, 'utf8');
      } else {
        logs = `No migration log file available for migration ${migrationId}`;
      }
    } catch (error) {
      console.warn('Could not get migration logs:', error.message);
      logs = `Error reading migration logs: ${error.message}`;
    }

    // Check if migration is completed - if so, use cached data instead of live bucket listing
    const isCompleted = migration.status === 'completed' || 
                       migration.status === 'verified' || 
                       migration.status === 'completed_with_differences' ||
                       migration.status === 'failed';

    // 2. Add bucket comparison section
    logs += `\n\n${'='.repeat(80)}\n`;
    logs += `BUCKET COMPARISON & ANALYSIS\n`;
    logs += `${'='.repeat(80)}\n`;
    logs += `Migration ID: ${migrationId}\n`;
    logs += `Status: ${migration.status || 'Unknown'}\n`;
    logs += `Generated at: ${new Date().toISOString()}\n`;
    logs += `Source: ${migration.config?.source || 'Unknown'}\n`;
    logs += `Destination: ${migration.config?.destination || 'Unknown'}\n`;
    
    if (isCompleted) {
      logs += `Note: Using cached data for completed migration (no live bucket scan)\n`;
    }
    logs += `${'='.repeat(80)}\n\n`;

    if (isCompleted && migration.reconciliation) {
      // 3. For completed migrations, use reconciliation data instead of live bucket listing
      logs += `SOURCE BUCKET STATS (from reconciliation data)\n`;
      logs += `${'─'.repeat(60)}\n`;
      if (migration.reconciliation.sourceStats) {
        logs += `Files detected: ${migration.reconciliation.sourceStats.objectCount || 0}\n`;
        logs += `Total size: ${this.formatBytes(migration.reconciliation.sourceStats.totalSize || 0)}\n`;
      } else {
        logs += `Files detected: ${migration.stats?.totalObjects || 0}\n`;
        logs += `Total size: ${this.formatBytes(migration.stats?.totalSize || 0)}\n`;
      }
      logs += `\n`;

      logs += `DESTINATION BUCKET STATS (from reconciliation data)\n`;
      logs += `${'─'.repeat(60)}\n`;
      if (migration.reconciliation.destStats) {
        logs += `Files detected: ${migration.reconciliation.destStats.objectCount || 0}\n`;
        logs += `Total size: ${this.formatBytes(migration.reconciliation.destStats.totalSize || 0)}\n`;
      } else {
        logs += `Files detected: ${migration.stats?.transferredObjects || 0}\n`;
        logs += `Total size: ${this.formatBytes(migration.stats?.transferredSize || 0)}\n`;
      }
      logs += `\n`;
    } else {
      // 3. For active migrations, get live source bucket listing
      if (migration.config?.source) {
        try {
          logs += `SOURCE BUCKET ANALYSIS (${migration.config.source}) - LIVE SCAN\n`;
          logs += `${'─'.repeat(60)}\n`;
          const sourceListing = await this.getBucketListing(migration.config.source);
          logs += sourceListing;
          logs += `\n`;
        } catch (error) {
          console.warn('Could not get source bucket listing:', error.message);
          logs += `Error getting source bucket listing: ${error.message}\n\n`;
        }
      }

      // 4. For active migrations, get live destination bucket listing
      if (migration.config?.destination) {
        try {
          logs += `DESTINATION BUCKET ANALYSIS (${migration.config.destination}) - LIVE SCAN\n`;
          logs += `${'─'.repeat(60)}\n`;
          const destListing = await this.getBucketListing(migration.config.destination);
          logs += destListing;
          logs += `\n`;
        } catch (error) {
          console.warn('Could not get destination bucket listing:', error.message);
          logs += `Error getting destination bucket listing: ${error.message}\n\n`;
        }
      }
    }

    // 5. Add detailed reconciliation report if available
    if (migration.reconciliation && migration.reconciliation.differences && migration.reconciliation.differences.length > 0) {
      logs += `DETAILED RECONCILIATION REPORT\n`;
      logs += `${'='.repeat(80)}\n`;
      logs += `Migration completed with differences found during verification:\n\n`;
      
      // Summary
      logs += `SUMMARY\n`;
      logs += `${'─'.repeat(40)}\n`;
      logs += `• Missing files: ${migration.reconciliation.missingFiles?.length || 0}\n`;
      logs += `• Extra files: ${migration.reconciliation.extraFiles?.length || 0}\n`;
      logs += `• Size differences: ${migration.reconciliation.sizeDifferences?.length || 0}\n`;
      logs += `• Total differences: ${migration.reconciliation.differences?.length || 0}\n\n`;
      
      // Missing Files Details
      if (migration.reconciliation.missingFiles && migration.reconciliation.missingFiles.length > 0) {
        logs += `MISSING FILES (${migration.reconciliation.missingFiles.length})\n`;
        logs += `${'─'.repeat(40)}\n`;
        logs += `Files that exist in source but not in destination:\n\n`;
        migration.reconciliation.missingFiles.forEach((file, index) => {
          logs += `${index + 1}. ${file.path}\n`;
          if (file.sourceUrl) logs += `   Source: ${file.sourceUrl}\n`;
          if (file.sourceSize > 0) logs += `   Size: ${this.formatBytes(file.sourceSize)}\n`;
          logs += `\n`;
        });
      }
      
      // Extra Files Details  
      if (migration.reconciliation.extraFiles && migration.reconciliation.extraFiles.length > 0) {
        logs += `EXTRA FILES (${migration.reconciliation.extraFiles.length})\n`;
        logs += `${'─'.repeat(40)}\n`;
        logs += `Files that exist in destination but not in source:\n\n`;
        migration.reconciliation.extraFiles.forEach((file, index) => {
          logs += `${index + 1}. ${file.path}\n`;
          if (file.targetUrl) logs += `   Destination: ${file.targetUrl}\n`;
          if (file.targetSize > 0) logs += `   Size: ${this.formatBytes(file.targetSize)}\n`;
          logs += `\n`;
        });
      }
      
      // Size Differences Details
      if (migration.reconciliation.sizeDifferences && migration.reconciliation.sizeDifferences.length > 0) {
        logs += `SIZE DIFFERENCES (${migration.reconciliation.sizeDifferences.length})\n`;
        logs += `${'─'.repeat(40)}\n`;
        logs += `Files with different sizes between source and destination:\n\n`;
        migration.reconciliation.sizeDifferences.forEach((file, index) => {
          logs += `${index + 1}. ${file.path}\n`;
          logs += `   Status: ${file.status}\n`;
          if (file.sourceSize !== undefined && file.targetSize !== undefined) {
            logs += `   Source: ${this.formatBytes(file.sourceSize)} → Destination: ${this.formatBytes(file.targetSize)}\n`;
          }
          if (file.sourceUrl) logs += `   Source URL: ${file.sourceUrl}\n`;
          if (file.targetUrl) logs += `   Destination URL: ${file.targetUrl}\n`;
          logs += `\n`;
        });
      }
      
      // Other Differences
      const otherDifferences = migration.reconciliation.differences.filter(diff => 
        !migration.reconciliation.missingFiles?.includes(diff) &&
        !migration.reconciliation.extraFiles?.includes(diff) &&
        !migration.reconciliation.sizeDifferences?.includes(diff) &&
        diff.path && !diff.path.startsWith('unknown-')
      );
      
      if (otherDifferences.length > 0) {
        logs += `OTHER DIFFERENCES (${otherDifferences.length})\n`;
        logs += `${'─'.repeat(40)}\n`;
        logs += `Other types of differences found:\n\n`;
        otherDifferences.forEach((file, index) => {
          logs += `${index + 1}. ${file.path}\n`;
          logs += `   Status: ${file.status}\n`;
          if (file.sourceSize !== undefined && file.targetSize !== undefined && (file.sourceSize > 0 || file.targetSize > 0)) {
            logs += `   Source: ${this.formatBytes(file.sourceSize)} | Destination: ${this.formatBytes(file.targetSize)}\n`;
          }
          if (file.sourceUrl) logs += `   Source URL: ${file.sourceUrl}\n`;
          if (file.targetUrl) logs += `   Destination URL: ${file.targetUrl}\n`;
          logs += `\n`;
        });
      }
      
      logs += `${'='.repeat(80)}\n`;
    }

    logs += `${'='.repeat(80)}\n`;
    logs += `END OF COMPREHENSIVE MIGRATION LOG\n`;
    logs += `${'='.repeat(80)}\n`;

    return logs;
  }

  async getBucketListing(bucketPath) {
    // Check cache first
    const cacheKey = bucketPath;
    const cachedResult = this.bucketListingCache.get(cacheKey);
    if (cachedResult && (Date.now() - cachedResult.timestamp) < this.cacheTimeout) {
      console.log(`Using cached bucket listing for: ${bucketPath} (cached ${Math.round((Date.now() - cachedResult.timestamp) / 1000)}s ago)`);
      return cachedResult.data;
    }

    return new Promise((resolve, reject) => {
      const args = ['ls', assertS3Path(bucketPath), '--recursive', '--summarize'];
      const command = describeCommand(args);
      console.log(`Getting bucket listing: ${command}`);

      this.runMc(args, { maxBuffer: 1024 * 1024 * 10 }, (error, stdout, stderr) => {
        if (error) {
          console.log(`Bucket listing error for ${bucketPath}:`, error.message);
          // Don't reject, return error message instead
          const errorMessage = `Error listing bucket: ${error.message}\n` +
                  `Command: ${command}\n` +
                  `This might indicate:\n` +
                  `• Bucket doesn't exist\n` +
                  `• Access permission issues\n` +
                  `• Network connectivity problems\n` +
                  `• MinIO client configuration issues\n\n`;
          
          // Cache error results briefly (1 minute) to avoid repeated failures
          this.bucketListingCache.set(cacheKey, {
            data: errorMessage,
            timestamp: Date.now()
          });
          
          resolve(errorMessage);
          return;
        }

        if (stderr && stderr.trim()) {
          console.log(`Bucket listing stderr for ${bucketPath}:`, stderr);
        }

        try {
          if (!stdout || stdout.trim() === '') {
            const emptyMessage = `Bucket is empty: ${bucketPath}\n` +
                   `Total: 0 objects, 0 B\n\n`;
            
            // Cache empty bucket results
            this.bucketListingCache.set(cacheKey, {
              data: emptyMessage,
              timestamp: Date.now()
            });
            
            resolve(emptyMessage);
            return;
          }

          let listing = `Bucket: ${bucketPath}\n`;
          listing += `Command: ${command}\n`;
          listing += `Generated: ${new Date().toISOString()}\n\n`;

          // Parse the output to extract file listings and summary
          const lines = stdout.split('\n');
          let fileCount = 0;
          let totalSize = 0;
          let summaryFound = false;
          
          listing += `FILE LISTING:\n`;
          listing += `${'─'.repeat(40)}\n`;

          lines.forEach(line => {
            const trimmedLine = line.trim();
            if (!trimmedLine) return;

            // Check for summary line (usually at the end)
            if (trimmedLine.includes('Total:') || trimmedLine.includes('objects')) {
              listing += `\nSUMMARY:\n`;
              listing += `${trimmedLine}\n`;
              summaryFound = true;
              
              // Extract numbers from summary for our own tracking
              const objectMatch = trimmedLine.match(/(\d+)\s+objects?/i);
              const sizeMatch = trimmedLine.match(/(\d+(?:\.\d+)?)\s*([KMGT]?B)/i);
              
              if (objectMatch) {
                fileCount = parseInt(objectMatch[1]);
              }
              if (sizeMatch) {
                const size = parseFloat(sizeMatch[1]);
                const unit = sizeMatch[2];
                totalSize = this.convertToBytes(size, unit);
              }
            } else {
              // Regular file listing line
              if (trimmedLine.length > 0 && !trimmedLine.startsWith('[') && 
                  !trimmedLine.startsWith('mc:') && !trimmedLine.includes('WARNING')) {
                listing += `${trimmedLine}\n`;
                // Don't increment here, we'll get correct count from summary or manual parsing
              }
            }
          });

          // Don't add ANALYSIS section as it's redundant with SUMMARY

          listing += `\n`;
          
          // Cache the result for future use
          this.bucketListingCache.set(cacheKey, {
            data: listing,
            timestamp: Date.now()
          });
          
          resolve(listing);

        } catch (parseError) {
          console.error(`Parse error in getBucketListing:`, parseError);
          resolve(`Error parsing bucket listing: ${parseError.message}\n` +
                  `Raw output:\n${stdout}\n\n`);
        }
      });
    });
  }

  async cancelMigration(migrationId) {
    const migration = this.activeMigrations.get(migrationId);
    if (!migration) {
      throw new Error('Migration not found');
    }

    if (migration.process || migration.status === 'starting') {
      migration.stopIntent = 'cancel';
      migration.status = 'cancelled';
      migration.endTime = new Date().toISOString();
      migration.process?.kill('SIGTERM');
      this.broadcastMigrationUpdate(migration);
    }

    return { success: true };
  }

  async pauseMigration(migrationId) {
    const migration = this.activeMigrations.get(migrationId) || database.getMigration(migrationId);
    if (!migration) {
      throw new Error('Migration not found');
    }
    if (!['starting', 'running', 'reconciling'].includes(migration.status)) {
      throw new Error('Only a running migration can be paused');
    }

    migration.stopIntent = 'pause';
    migration.status = 'paused';
    migration.endTime = new Date().toISOString();

    if (migration.process) {
      migration.process.kill('SIGTERM');
    }

    this.activeMigrations.set(migrationId, migration);
    this.broadcastMigrationUpdate(migration);
    return { success: true, status: 'paused' };
  }

  async resumeMigration(migrationId) {
    const migration = database.getMigration(migrationId);
    if (!migration) {
      throw new Error('Migration not found');
    }
    if (!canResumeMigration(migration.status)) {
      throw new Error('Only paused, failed, or cancelled migrations can be resumed');
    }
    if (!migration.config?.source || !migration.config?.destination || migration.config.source === 'Unknown') {
      throw new Error('Migration config is missing and cannot be resumed');
    }

    const result = await this.startMigration({
      source: migration.config.source,
      destination: migration.config.destination,
      options: migration.config.options || {}
    });

    return { ...result, resumedFrom: migrationId };
  }

  getMigrationStatus(migrationId) {
    // First check active migrations
    let migration = this.activeMigrations.get(migrationId);
    
    // If not found in active migrations, check database
    if (!migration) {
      migration = database.getMigration(migrationId);
      if (!migration) {
        throw new Error('Migration not found');
      }
    }

    return {
      id: migration.id,
      config: migration.config, // Include config with source/destination paths
      status: migration.status,
      progress: migration.progress,
      stats: migration.stats,
      errors: migration.errors,
      reconciliation: migration.reconciliation,
      startTime: migration.startTime,
      endTime: migration.endTime,
      duration: migration.endTime ? 
        (new Date(migration.endTime).getTime() - new Date(migration.startTime).getTime()) / 1000 : 
        migration.startTime ? (new Date().getTime() - new Date(migration.startTime).getTime()) / 1000 : 0
    };
  }

  getAllMigrations() {
    try {
      // Get fresh data from database to ensure consistency
      return database.getAllMigrations();
    } catch (error) {
      console.error('Failed to get migrations from database:', error);
      // Fallback to in-memory data
      return Array.from(this.activeMigrations.values()).map(migration => ({
        id: migration.id,
        config: migration.config,
        status: migration.status,
        progress: migration.progress,
        startTime: migration.startTime,
        endTime: migration.endTime,
        stats: migration.stats,
        errors: migration.errors,
        reconciliation: migration.reconciliation,
        duration: migration.endTime ? 
          (new Date(migration.endTime).getTime() - new Date(migration.startTime).getTime()) / 1000 : 
          (new Date().getTime() - new Date(migration.startTime).getTime()) / 1000
      }));
    }
  }

  getMigrationStats() {
    try {
      return database.getMigrationStats();
    } catch (error) {
      console.error('Failed to get migration stats from database:', error);
      // Fallback calculation
      const migrations = Array.from(this.activeMigrations.values());
      const total = migrations.length;
      const completed = migrations.filter(m => m.status === 'completed' || m.status === 'verified').length;
      const running = migrations.filter(m => m.status === 'running' || m.status === 'reconciling').length;
      const failed = migrations.filter(m => m.status === 'failed').length;
      
      return {
        total,
        completed,
        running,
        failed,
        cancelled: migrations.filter(m => m.status === 'cancelled').length,
        completed_with_differences: migrations.filter(m => m.status === 'completed_with_differences').length,
        success_rate: total > 0 ? ((completed / total) * 100) : 0
      };
    }
  }

  formatBytes(bytes) {
    if (bytes === 0) return '0 B';
    const k = 1024;
    const sizes = ['B', 'KB', 'MB', 'GB', 'TB'];
    const i = Math.floor(Math.log(bytes) / Math.log(k));
    return parseFloat((bytes / Math.pow(k, i)).toFixed(2)) + ' ' + sizes[i];
  }

  parseSize(sizeStr) {
    const units = { B: 1, KB: 1024, MB: 1024**2, GB: 1024**3, TB: 1024**4 };
    const match = sizeStr.match(/^([\d.]+)\s*([KMGT]?B)$/i);
    if (match) {
      return parseFloat(match[1]) * (units[match[2].toUpperCase()] || 1);
    }
    return 0;
  }

  /**
   * Estimate migration size using smart multi-method detection
   * @param {string} bucketPath - Source bucket path
   * @param {number} maxSampleObjects - Maximum objects to sample for estimation
   * @returns {Object} Estimation results with object count, size, and method used
   */
  async estimateMigrationSize(bucketPath, maxSampleObjects = LARGE_SCALE_THRESHOLD + 1) {
    console.log(`🔍 Estimating migration size for: ${bucketPath}`);
    
    // Initialize cache if not exists
    if (!this.estimationCache) {
      this.estimationCache = new Map();
      this.cacheExpiryMs = 5 * 60 * 1000; // 5 minutes cache
    }
    
    // Check cache first
    const cacheKey = `estimate_${bucketPath}`;
    const cached = this.estimationCache.get(cacheKey);
    if (cached && (Date.now() - cached.timestamp) < this.cacheExpiryMs) {
      console.log(`📋 Using cached estimation for ${bucketPath}: ${cached.data.estimatedObjects} objects`);
      return cached.data;
    }
    
    try {
      // Method 1: Try quick bucket statistics (fastest)
      const quickStats = await this.getQuickBucketStats(bucketPath);
      if (quickStats.reliable) {
        this.cacheEstimation(cacheKey, quickStats);
        return quickStats;
      }
      
      // Method 2: Sampling-based estimation (fast)
      const sampledStats = await this.performSamplingEstimation(bucketPath, maxSampleObjects);
      this.cacheEstimation(cacheKey, sampledStats);
      return sampledStats;
      
    } catch (error) {
      console.warn(`⚠️ Size estimation failed for ${bucketPath}, defaulting to traditional mode:`, error.message);
      const fallback = { 
        estimatedObjects: 0, 
        estimatedSize: 0, 
        method: 'fallback', 
        reliable: false,
        error: error.message 
      };
      this.cacheEstimation(cacheKey, fallback);
      return fallback;
    }
  }

  /**
   * Get quick bucket statistics using mc ls --summarize
   */
  async getQuickBucketStats(bucketPath) {
    return new Promise((resolve, reject) => {
      const timeout = 10000; // 10 second timeout
      const args = ['ls', assertS3Path(bucketPath), '--recursive', '--summarize'];

      console.log(`⚡ Quick stats command: ${describeCommand(args)}`);

      this.runMc(args, { timeout }, (error, stdout, stderr) => {
        if (error) {
          console.log(`⚠️ Quick stats failed for ${bucketPath}: ${error.message}`);
          resolve({ estimatedObjects: 0, estimatedSize: 0, method: 'quick-failed', reliable: false });
          return;
        }
        
        try {
          // The output ends with "Total Size: 500.5 GiB" and "Total Objects: 2500000".
          // Look at the end only: object names above it can contain any text.
          const lines = stdout.trim().split('\n');
          const summary = lines.slice(-2).join('\n');
          const objectMatch = summary.match(/^Total Objects:\s*(\d+)\s*$/m);
          const sizeMatch = summary.match(/^Total Size:\s*(\d+(?:\.\d+)?)\s*([KMGT]?i?B)\s*$/m);

          if (objectMatch) {
            const objectCount = parseInt(objectMatch[1]);
            const sizeBytes = sizeMatch ? this.parseSizeWithUnit(sizeMatch[1], sizeMatch[2]) : 0;
              
            console.log(`✅ Quick stats success: ${objectCount} objects, ${this.formatBytes(sizeBytes)}`);
              
            resolve({
              estimatedObjects: objectCount,
              estimatedSize: sizeBytes,
              method: 'quick-summarize',
              reliable: true,
              duration: '1-3 seconds'
            });
            return;
          }
          
          // Fallback to line counting if summarize format is unexpected
          const lineCount = lines.filter(line => line.trim()).length;
          console.log(`📊 Quick stats fallback: ${lineCount} lines counted`);
          
          resolve({
            estimatedObjects: lineCount,
            estimatedSize: lineCount * 1024, // Rough estimate
            method: 'quick-linecount',
            reliable: lineCount > 0,
            duration: '1-3 seconds'
          });
          
        } catch (parseError) {
          console.warn(`⚠️ Quick stats parse error:`, parseError.message);
          resolve({ estimatedObjects: 0, estimatedSize: 0, method: 'quick-parse-failed', reliable: false });
        }
      });
    });
  }

  /**
   * Perform sampling-based estimation for large buckets
   */
  async performSamplingEstimation(bucketPath, maxSampleObjects) {
    return new Promise((resolve, reject) => {
      console.log(`🎯 Starting sampling estimation for ${bucketPath} (max ${maxSampleObjects} objects)`);
      
      const args = ['ls', assertS3Path(bucketPath), '--recursive', '--json'];
      const process = spawn(this.mcPath, args, { stdio: ['ignore', 'pipe', 'pipe'] });
      
      let objectCount = 0;
      let totalSize = 0;
      let buffer = '';
      let sampleStartTime = Date.now();
      let estimationComplete = false;
      
      const timeout = setTimeout(() => {
        if (!estimationComplete) {
          estimationComplete = true;
          process.kill();
          
          // Extrapolate based on time-based sampling
          const samplingDuration = Date.now() - sampleStartTime;
          const objectsPerSecond = objectCount / (samplingDuration / 1000);
          const estimatedTotal = Math.round(objectsPerSecond * 60); // Estimate objects processable in 1 minute
          
          console.log(`⏱️ Time-based estimation: ${objectCount} objects in ${samplingDuration}ms, estimated ${estimatedTotal} total`);
          
          resolve({
            estimatedObjects: Math.max(estimatedTotal, objectCount),
            estimatedSize: totalSize * Math.max(estimatedTotal / objectCount, 1),
            method: 'time-based-sampling',
            reliable: objectCount > 100,
            sampleSize: objectCount,
            duration: `${Math.round(samplingDuration / 1000)} seconds`
          });
        }
      }, 15000); // 15 second timeout
      
      process.stdout.on('data', (data) => {
        if (estimationComplete) return;
        
        buffer += data.toString();
        const lines = buffer.split('\n');
        buffer = lines.pop() || ''; // Keep incomplete line
        
        for (const line of lines) {
          if (line.trim()) {
            try {
              const objectInfo = JSON.parse(line);
              if (objectInfo.type === 'file' || objectInfo.size > 0) {
                objectCount++;
                totalSize += objectInfo.size || 0;
                
                // Early detection of large-scale migration
                if (objectCount > LARGE_SCALE_THRESHOLD) {
                  estimationComplete = true;
                  clearTimeout(timeout);
                  process.kill();
                  
                  console.log(`🚀 Large-scale detected early: ${objectCount}+ objects confirmed`);
                  
                  resolve({
                    estimatedObjects: objectCount,
                    estimatedSize: totalSize,
                    method: 'early-large-scale-detection',
                    reliable: true,
                    isDefinitelyLargeScale: true,
                    sampleSize: objectCount,
                    duration: `${Math.round((Date.now() - sampleStartTime) / 1000)} seconds`
                  });
                  return;
                }
                
                // Check if we've reached our sample limit
                if (objectCount >= maxSampleObjects) {
                  estimationComplete = true;
                  clearTimeout(timeout);
                  process.kill();
                  
                  // Extrapolate based on sample
                  const projectionFactor = this.calculateProjectionFactor(objectCount, maxSampleObjects);
                  const estimatedTotal = Math.round(objectCount * projectionFactor);
                  
                  console.log(`📊 Sample-based estimation: ${objectCount} sampled, projected ${estimatedTotal} total (factor: ${projectionFactor})`);
                  
                  resolve({
                    estimatedObjects: estimatedTotal,
                    estimatedSize: totalSize * projectionFactor,
                    method: 'sample-based-projection',
                    reliable: true,
                    sampleSize: objectCount,
                    projectionFactor,
                    duration: `${Math.round((Date.now() - sampleStartTime) / 1000)} seconds`
                  });
                  return;
                }
              }
            } catch (parseError) {
              // Skip invalid JSON lines
            }
          }
        }
      });
      
      process.on('close', (code) => {
        if (!estimationComplete) {
          estimationComplete = true;
          clearTimeout(timeout);
          
          console.log(`✅ Sampling complete: ${objectCount} objects found (exact count)`);
          
          resolve({
            estimatedObjects: objectCount,
            estimatedSize: totalSize,
            method: 'complete-enumeration',
            reliable: true,
            isExactCount: true,
            sampleSize: objectCount,
            duration: `${Math.round((Date.now() - sampleStartTime) / 1000)} seconds`
          });
        }
      });
      
      process.on('error', (error) => {
        if (!estimationComplete) {
          estimationComplete = true;
          clearTimeout(timeout);
          console.error(`❌ Sampling estimation failed:`, error);
          reject(error);
        }
      });
    });
  }

  /**
   * Calculate projection factor for sample-based estimation
   */
  calculateProjectionFactor(sampleSize, maxSampleSize) {
    if (sampleSize < maxSampleSize) {
      return 1; // We got complete enumeration
    }
    
    // Conservative projection factors based on sample size
    if (sampleSize >= 10000) return 5;   // Large sample: conservative 5x projection
    if (sampleSize >= 5000) return 10;   // Medium sample: 10x projection  
    if (sampleSize >= 1000) return 20;   // Small sample: 20x projection
    return 50; // Very small sample: aggressive projection
  }

  /**
   * Parse size string with unit to bytes
   */
  parseSizeWithUnit(value, unit) {
    const numValue = parseFloat(value);
    const normalizedUnit = unit.toLowerCase().replace('i', ''); // Handle GiB vs GB
    
    switch (normalizedUnit) {
      case 'b': return numValue;
      case 'kb': case 'k': return numValue * 1024;
      case 'mb': case 'm': return numValue * 1024 * 1024;
      case 'gb': case 'g': return numValue * 1024 * 1024 * 1024;
      case 'tb': case 't': return numValue * 1024 * 1024 * 1024 * 1024;
      default: return numValue;
    }
  }

  /**
   * Cache estimation results
   */
  cacheEstimation(key, data) {
    if (!this.estimationCache) {
      this.estimationCache = new Map();
    }
    this.estimationCache.set(key, {
      data,
      timestamp: Date.now()
    });
    console.log(`💾 Cached estimation for ${key}: ${data.estimatedObjects} objects`);
  }
}

module.exports = new MinioClientService();