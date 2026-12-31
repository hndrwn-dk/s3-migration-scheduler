const { spawn } = require('child_process');
const fs = require('fs');
const path = require('path');
const EventEmitter = require('events');
const Database = require('better-sqlite3');
const database = require('./database');
const { assertS3Path, readMcErrorLine } = require('./mcCommand');

const COMPARE_BATCH_SIZE = 5000;

// Differences are stored and sent as one JSON text, so millions of them would
// not fit. The exact numbers are in the reconciliation stats.
const MAX_LISTED_PER_KIND = 1000;

// Lets requests and progress updates through between batches of database work.
const nextTurn = () => new Promise((resolve) => setImmediate(resolve));

class StreamingReconciliation extends EventEmitter {
  constructor() {
    super();
    this.activeReconciliations = new Map();
    this.openInventories = new Set();
    this.mcPath = (process.env.MC_PATH || 'mc').replace(/^"(.*)"$/, '$1');
  }

  /**
   * Start large-scale reconciliation for millions of objects
   * @param {Object} migration - Migration object with source/destination
   * @param {Object} options - Reconciliation options
   */
  async startLargeScaleReconciliation(migration, options = {}) {
    const {
      chunkSize = 10000,
      maxConcurrentChunks = 4,
      enableCheckpoints = true,
      skipContentVerification = false
    } = options;

    console.log(`🔄 Starting large-scale reconciliation for migration ${migration.id}`);
    console.log(`📊 Configuration: chunkSize=${chunkSize}, maxConcurrent=${maxConcurrentChunks}`);

    let inventory = null;
    try {
      // Initialize reconciliation state
      migration.reconciliation = {
        status: 'initializing',
        startTime: new Date().toISOString(),
        progress: {
          sourceObjectsProcessed: 0,
          destinationObjectsProcessed: 0,
          totalSourceObjects: 0,
          totalDestinationObjects: 0,
          chunksCompleted: 0,
          currentPhase: 'inventory_collection'
        },
        config: {
          chunkSize,
          maxConcurrentChunks,
          enableCheckpoints,
          skipContentVerification
        },
        differences: [],
        stats: {
          missingInDestination: 0,
          missingInSource: 0,
          sizeMismatches: 0,
          contentMismatches: 0,
          perfectMatches: 0
        }
      };

      this.activeReconciliations.set(migration.id, migration);
      
      // Create reconciliation database
      inventory = this.openInventory(migration.id);
      
      // Phase 1: Streaming inventory collection
      await this.collectStreamingInventory(migration, inventory);
      
      // Phase 2: Chunked comparison
      await this.performChunkedComparison(migration, inventory);
      
      // Phase 3: Generate final report
      await this.generateReconciliationReport(migration);
      
      migration.reconciliation.status = 'completed';
      migration.reconciliation.endTime = new Date().toISOString();
      
      console.log(`✅ Large-scale reconciliation completed for migration ${migration.id}`);
      
    } catch (error) {
      console.error('❌ Large-scale reconciliation failed for migration %s:', migration.id, error);
      migration.reconciliation.status = 'failed';
      migration.reconciliation.error = error.message;
      migration.reconciliation.endTime = new Date().toISOString();
    } finally {
      if (inventory) this.closeInventory(migration.id, inventory);
    }

    // Emit completion event
    this.emit('reconciliation:complete', migration);
    
    return migration.reconciliation;
  }

  /**
   * Path of a reconciliation file, next to the main database
   */
  dataFile(prefix, migrationId, extension) {
    if (typeof migrationId !== 'string' || !/^[A-Za-z0-9_-]+$/.test(migrationId)) {
      const error = new Error('Migration id is not valid');
      error.status = 400;
      throw error;
    }
    // The id was checked above, so it cannot hold a path.
    // nosemgrep: javascript.lang.security.audit.path-traversal.path-join-resolve-traversal.path-join-resolve-traversal
    return path.join(path.dirname(database.dbPath), `${prefix}_${migrationId}.${extension}`);
  }

  /**
   * Create the temporary SQLite file that holds both listings during one run
   */
  openInventory(migrationId) {
    if (this.openInventories.has(migrationId)) {
      throw new Error('A reconciliation is already running for this migration');
    }

    const dbPath = this.dataFile('reconciliation', migrationId, 'db');
    this.removeInventoryFile(dbPath);

    const db = new Database(dbPath);
    try {
      // The file is thrown away after the run, so it does not need to survive a crash.
      db.pragma('journal_mode = MEMORY');
      db.pragma('synchronous = OFF');
      db.exec(`
        CREATE TABLE object_inventory (
          bucket_type TEXT NOT NULL,
          object_key TEXT NOT NULL,
          size INTEGER NOT NULL,
          etag TEXT NOT NULL,
          PRIMARY KEY (object_key, bucket_type)
        ) WITHOUT ROWID
      `);
    } catch (error) {
      db.close();
      throw error;
    }

    this.openInventories.add(migrationId);
    return db;
  }

  closeInventory(migrationId, db) {
    this.openInventories.delete(migrationId);
    try {
      db.close();
      this.removeInventoryFile(db.name);
    } catch (error) {
      // The next run or a cleanup request removes the file.
      console.warn('⚠️ Could not remove %s:', db.name, error.message);
    }
  }

  removeInventoryFile(dbPath) {
    fs.rmSync(dbPath, { force: true });
    fs.rmSync(`${dbPath}-journal`, { force: true });
  }

  /**
   * Collect inventory using streaming approach to handle millions of objects
   */
  async collectStreamingInventory(migration, inventory) {
    console.log(`📥 Starting streaming inventory collection for migration ${migration.id}`);
    
    migration.reconciliation.progress.currentPhase = 'inventory_collection';
    migration.reconciliation.status = 'collecting_inventory';

    // Wait for both listings to stop, even after a failure, so that nothing is
    // still writing when the inventory is closed.
    const stop = new AbortController();
    let failure = null;
    await Promise.all(['source', 'destination'].map((bucketType) =>
      this.streamBucketInventory(migration, bucketType, migration.config[bucketType], inventory, stop.signal)
        .catch((error) => {
          failure = failure || error;
          stop.abort();
        })
    ));
    if (failure) throw failure;

    const { progress } = migration.reconciliation;
    const totals = this.getInventoryTotals(inventory);
    progress.totalSourceObjects = totals.source.objectCount;
    progress.totalDestinationObjects = totals.destination.objectCount;
    migration.reconciliation.sourceStats = totals.source;
    migration.reconciliation.destStats = totals.destination;

    console.log(`✅ Inventory collection completed for migration ${migration.id}`);
  }

  /**
   * Stream bucket inventory efficiently without loading everything into memory
   */
  async streamBucketInventory(migration, bucketType, bucketPath, inventory, signal) {
    return new Promise((resolve, reject) => {
      console.log(`🔄 Starting ${bucketType} inventory stream: ${bucketPath}`);

      const args = ['ls', assertS3Path(bucketPath), '--recursive', '--json'];
      const process = spawn(this.mcPath, args, {
        stdio: ['ignore', 'pipe', 'pipe'],
        signal
      });

      let buffer = '';
      let failureReason = null;
      let stderrText = '';
      let chunkId = 0;
      let currentChunk = [];
      let totalProcessed = 0;
      const chunkSize = migration.reconciliation.config.chunkSize;
      const progressField = `${bucketType}ObjectsProcessed`;

      const saveChunk = () => {
        if (currentChunk.length === 0) return;
        this.processBucketChunk(inventory, bucketType, currentChunk);
        totalProcessed += currentChunk.length;
        migration.reconciliation.progress[progressField] = totalProcessed;
        this.emit('reconciliation:progress', {
          migrationId: migration.id,
          phase: 'inventory_collection',
          bucketType,
          processed: totalProcessed,
          chunkId
        });
        currentChunk = [];
        chunkId++;
      };

      const readLine = (line) => {
        if (!line.trim()) return;
        const mcError = readMcErrorLine(line);
        if (mcError) throw new Error(mcError);

        let objectInfo;
        try {
          objectInfo = JSON.parse(line);
        } catch (parseError) {
          // Skipping the line would leave an object out of the comparison.
          throw new Error(`could not read listing line: ${line.slice(0, 200)}`);
        }

        // Only process actual files, not directories
        if (objectInfo.type === 'file' || objectInfo.size > 0) {
          currentChunk.push(objectInfo);
          if (currentChunk.length >= chunkSize) saveChunk();
        }
      };

      // Errors thrown in a stream handler would stop the server, so keep the
      // first one and report it once the process has closed.
      const attempt = (work) => {
        if (failureReason) return;
        try {
          work();
        } catch (error) {
          failureReason = error.message;
          process.kill();
        }
      };

      // Decode as a stream: a character can be split between two reads.
      process.stdout.setEncoding('utf8');
      process.stdout.on('data', (data) => attempt(() => {
        const lines = (buffer + data).split('\n');
        buffer = lines.pop(); // Keep incomplete line
        lines.forEach(readLine);
      }));

      process.stderr.on('data', (data) => {
        const error = data.toString();
        stderrText = (stderrText + error).slice(-2000);
        console.warn('⚠️ %s inventory warning:', bucketType, error);
      });

      process.on('close', (code) => {
        attempt(() => {
          // A failed listing can stop in the middle of a line.
          if (code === 0 || readMcErrorLine(buffer)) readLine(buffer);
          if (code === 0) saveChunk();
        });

        if (code === 0 && !failureReason) {
          console.log(`✅ ${bucketType} inventory completed: ${totalProcessed} objects in ${chunkId} chunks`);
          resolve({ totalObjects: totalProcessed, totalChunks: chunkId });
        } else {
          const reason = failureReason || stderrText.trim() || `mc exited with code ${code}`;
          reject(new Error(`${bucketType} inventory failed: ${reason}`));
        }
      });

      process.on('error', (error) => {
        // After a stop request, 'close' follows once the process has ended.
        if (error.name === 'AbortError') return;
        console.error('❌ %s inventory process error:', bucketType, error);
        reject(new Error(`${bucketType} inventory failed: ${error.message}`));
      });
    });
  }

  /**
   * Save a chunk of listed objects. Any database error reaches the caller.
   */
  processBucketChunk(inventory, bucketType, chunk) {
    const insert = inventory.prepare(`
      INSERT OR REPLACE INTO object_inventory (bucket_type, object_key, size, etag)
      VALUES (?, ?, ?, ?)
    `);
    // One row per statement keeps clear of SQLite's bound-variable limit.
    inventory.transaction(() => {
      for (const object of chunk) {
        insert.run(bucketType, object.key, object.size || 0, object.etag || '');
      }
    })();
  }

  getInventoryTotals(inventory) {
    const totals = {
      source: { objectCount: 0, totalSize: 0 },
      destination: { objectCount: 0, totalSize: 0 }
    };
    const rows = inventory.prepare(`
      SELECT bucket_type, COUNT(*) AS objectCount, SUM(size) AS totalSize
      FROM object_inventory
      GROUP BY bucket_type
    `).all();
    for (const { bucket_type: bucketType, objectCount, totalSize } of rows) {
      totals[bucketType] = { objectCount, totalSize };
    }
    return totals;
  }

  /**
   * Perform chunked comparison using database queries instead of in-memory operations
   */
  async performChunkedComparison(migration, inventory) {
    console.log(`🔍 Starting chunked comparison for migration ${migration.id}`);

    const { progress, stats } = migration.reconciliation;
    progress.currentPhase = 'comparison';
    migration.reconciliation.status = 'comparing';

    const total = inventory.prepare(`
      SELECT COUNT(DISTINCT object_key) AS total FROM object_inventory
    `).get().total;
    console.log(`📊 Total unique objects to compare: ${total}`);

    const counters = {
      missing: 'missingInDestination',
      extra: 'missingInSource',
      'size-differs': 'sizeMismatches',
      differs: 'contentMismatches',
      match: 'perfectMatches'
    };

    // Kept apart until the end: progress updates send the whole reconciliation.
    const differences = [];
    let processed = 0;
    let lastKey = null;

    while (true) {
      const rows = this.compareObjectBatch(inventory, lastKey, COMPARE_BATCH_SIZE);
      if (rows.length === 0) break;

      for (const row of rows) {
        const count = ++stats[counters[row.status]];
        if (row.status !== 'match' && count <= MAX_LISTED_PER_KIND) {
          // Same shape as the differences found by mc diff.
          differences.push({
            path: row.object_key,
            status: row.status,
            sourceSize: row.source_size || 0,
            targetSize: row.dest_size || 0,
            sourceEtag: row.source_etag || '',
            targetEtag: row.dest_etag || ''
          });
        }
      }

      processed += rows.length;
      lastKey = rows[rows.length - 1].object_key;
      progress.chunksCompleted++;

      this.emit('reconciliation:progress', {
        migrationId: migration.id,
        phase: 'comparison',
        processed,
        total,
        percentage: Math.round((processed / total) * 100)
      });
      await nextTurn();
    }

    migration.reconciliation.differences = differences;
    migration.reconciliation.differencesTruncated = processed - stats.perfectMatches > differences.length;
    console.log(`✅ Comparison completed for migration ${migration.id}: ${processed} objects processed`);
  }

  /**
   * Compare the next batch of object keys after lastKey. ETags are compared only
   * when both are plain hashes: a multipart ETag depends on how the object was
   * uploaded, so it can differ between identical copies.
   */
  compareObjectBatch(inventory, lastKey, batchSize) {
    return inventory.prepare(`
      SELECT
        keys.object_key,
        CASE
          WHEN s.object_key IS NULL THEN 'extra'
          WHEN d.object_key IS NULL THEN 'missing'
          WHEN s.size != d.size THEN 'size-differs'
          WHEN s.etag != d.etag
            AND length(s.etag) = 32 AND length(d.etag) = 32 THEN 'differs'
          ELSE 'match'
        END AS status,
        s.size AS source_size,
        d.size AS dest_size,
        s.etag AS source_etag,
        d.etag AS dest_etag
      FROM (
        SELECT DISTINCT object_key
        FROM object_inventory
        ${lastKey === null ? '' : 'WHERE object_key > @lastKey'}
        ORDER BY object_key
        LIMIT @batchSize
      ) keys
      LEFT JOIN object_inventory s
        ON s.object_key = keys.object_key AND s.bucket_type = 'source'
      LEFT JOIN object_inventory d
        ON d.object_key = keys.object_key AND d.bucket_type = 'destination'
      ORDER BY keys.object_key
    `).all({ lastKey, batchSize });
  }

  /**
   * Generate comprehensive reconciliation report
   */
  async generateReconciliationReport(migration) {
    console.log(`📋 Generating reconciliation report for migration ${migration.id}`);
    
    migration.reconciliation.progress.currentPhase = 'reporting';

    const stats = migration.reconciliation.stats;
    const totalObjects = stats.perfectMatches + stats.missingInDestination + 
                        stats.missingInSource + stats.sizeMismatches + stats.contentMismatches;

    const report = {
      migrationId: migration.id,
      summary: {
        totalObjectsCompared: totalObjects,
        perfectMatches: stats.perfectMatches,
        totalDifferences: stats.missingInDestination + stats.missingInSource + 
                         stats.sizeMismatches + stats.contentMismatches,
        successRate: totalObjects > 0 ? ((stats.perfectMatches / totalObjects) * 100).toFixed(2) : 0
      },
      breakdown: {
        missingInDestination: stats.missingInDestination,
        missingInSource: stats.missingInSource,
        sizeMismatches: stats.sizeMismatches,
        contentMismatches: stats.contentMismatches
      },
      performance: {
        startTime: migration.reconciliation.startTime,
        endTime: migration.reconciliation.endTime,
        totalDuration: this.calculateDuration(migration.reconciliation.startTime),
        sourceObjectsProcessed: migration.reconciliation.progress.sourceObjectsProcessed,
        destinationObjectsProcessed: migration.reconciliation.progress.destinationObjectsProcessed
      },
      recommendations: this.generateRecommendations(stats)
    };

    // Save report to file
    const reportPath = this.dataFile('reconciliation_report', migration.id, 'json');
    fs.writeFileSync(reportPath, JSON.stringify(report, null, 2));

    migration.reconciliation.reportPath = reportPath;
    migration.reconciliation.report = report;

    console.log(`✅ Reconciliation report generated: ${reportPath}`);
    return report;
  }

  /**
   * Generate recommendations based on reconciliation results
   */
  generateRecommendations(stats) {
    const recommendations = [];

    if (stats.missingInDestination > 0) {
      recommendations.push({
        type: 'missing_files',
        severity: 'high',
        message: `${stats.missingInDestination} files are missing in destination`,
        action: 'Run incremental sync to copy missing files'
      });
    }

    if (stats.sizeMismatches > 0) {
      recommendations.push({
        type: 'size_mismatches',
        severity: 'high',
        message: `${stats.sizeMismatches} files have size mismatches`,
        action: 'Re-copy files with size differences'
      });
    }

    if (stats.contentMismatches > 0) {
      recommendations.push({
        type: 'content_mismatches',
        severity: 'medium',
        message: `${stats.contentMismatches} files have content/ETag mismatches`,
        action: 'Verify and re-copy files if necessary'
      });
    }

    if (stats.missingInSource > 0) {
      recommendations.push({
        type: 'extra_files',
        severity: 'low',
        message: `${stats.missingInSource} extra files found in destination`,
        action: 'Review and clean up if necessary'
      });
    }

    if (recommendations.length === 0) {
      recommendations.push({
        type: 'perfect_migration',
        severity: 'info',
        message: 'Perfect migration! All files match exactly',
        action: 'No action required'
      });
    }

    return recommendations;
  }

  /**
   * Calculate duration in human-readable format
   */
  calculateDuration(startTime) {
    const start = new Date(startTime);
    const now = new Date();
    const diffMs = now - start;
    
    const hours = Math.floor(diffMs / (1000 * 60 * 60));
    const minutes = Math.floor((diffMs % (1000 * 60 * 60)) / (1000 * 60));
    const seconds = Math.floor((diffMs % (1000 * 60)) / 1000);
    
    return `${hours}h ${minutes}m ${seconds}s`;
  }

  /**
   * Clean up reconciliation resources
   */
  async cleanupReconciliation(migrationId) {
    const dbPath = this.dataFile('reconciliation', migrationId, 'db');
    if (this.openInventories.has(migrationId)) {
      const error = new Error('Reconciliation is still running');
      error.status = 409;
      throw error;
    }

    this.removeInventoryFile(dbPath);
    this.activeReconciliations.delete(migrationId);
    console.log(`🧹 Cleaned up reconciliation resources for migration ${migrationId}`);
  }

  /**
   * Get reconciliation progress for a migration
   */
  getReconciliationProgress(migrationId) {
    const migration = this.activeReconciliations.get(migrationId);
    if (!migration?.reconciliation) {
      return null;
    }

    return {
      id: migrationId,
      status: migration.reconciliation.status,
      progress: migration.reconciliation.progress,
      stats: migration.reconciliation.stats,
      startTime: migration.reconciliation.startTime,
      currentPhase: migration.reconciliation.progress.currentPhase
    };
  }
}

module.exports = new StreamingReconciliation();
module.exports.MAX_LISTED_PER_KIND = MAX_LISTED_PER_KIND;