import express, { type Request, Response, NextFunction } from 'express';
import { createServer } from 'http';
import { fileURLToPath } from 'url';
import path from 'path';
import { firehoseClient } from '../../server/services/firehose';
import { eventProcessor } from '../../server/services/event-processor';
import { redisQueue } from '../../server/services/redis-queue';
import { logCollector } from '../../server/services/log-collector';
import { metricsService } from '../../server/services/metrics';
import { cacheService } from './services/cache';

// Import internal routes
import { profileRoutes } from './routes/profile';
import { feedRoutes } from './routes/feeds';
import { graphRoutes } from './routes/graph';
import { searchRoutes } from './routes/search';
import { notificationRoutes } from './routes/notifications';
import { feedGeneratorRoutes } from './routes/feed-generators';

const app = express();

// Disable X-Powered-By header
app.disable('x-powered-by');

// Trust proxy for proper IP detection
app.set('trust proxy', 1);

// JSON body parser
app.use(express.json({ limit: '10mb' }));

// Request logging
app.use((req, res, next) => {
  const start = Date.now();

  res.on('finish', () => {
    const duration = Date.now() - start;
    console.log(
      `[DATA_PLANE] ${req.method} ${req.path} ${res.statusCode} in ${duration}ms`
    );
  });

  next();
});

// Health check endpoint
app.get('/health', (_req, res) => {
  res.json({
    status: 'ok',
    service: 'data-plane',
    timestamp: new Date().toISOString(),
  });
});

// Readiness check endpoint
app.get('/ready', async (_req, res) => {
  try {
    const firehoseStatus = await firehoseClient.getStatus();
    const redisConnected = redisQueue.isConnected();
    const cacheStats = await cacheService.getStats();

    const ready =
      firehoseStatus.connected && redisConnected && cacheStats.connected;

    res.status(ready ? 200 : 503).json({
      ready,
      firehose: {
        connected: firehoseStatus.connected,
        cursor: firehoseStatus.currentCursor?.slice(0, 20) + '...',
      },
      redis: {
        connected: redisConnected,
      },
      cache: {
        connected: cacheStats.connected,
        keyCount: cacheStats.keyCount,
        memoryUsage: cacheStats.memoryUsage,
      },
      timestamp: new Date().toISOString(),
    });
  } catch (error) {
    res.status(503).json({
      ready: false,
      error: error instanceof Error ? error.message : String(error),
      timestamp: new Date().toISOString(),
    });
  }
});

// Metrics endpoint
app.get('/metrics', (_req, res) => {
  const metrics = {
    firehose: metricsService.getFirehoseMetrics(),
    eventProcessor: eventProcessor.getMetrics(),
    system: {
      uptime: process.uptime(),
      memory: process.memoryUsage(),
    },
  };

  res.json(metrics);
});

// Internal RPC routes (not exposed to public)
app.use('/internal', profileRoutes);
app.use('/internal', feedRoutes);
app.use('/internal', graphRoutes);
app.use('/internal', searchRoutes);
app.use('/internal', notificationRoutes);
app.use('/internal', feedGeneratorRoutes);

// Error handler
app.use(
  (
    err: Error & { status?: number },
    _req: Request,
    res: Response,
    _next: NextFunction
  ) => {
    const status = err.status || 500;
    const message = err.message || 'Internal Server Error';

    console.error('[DATA_PLANE] Error:', err);
    logCollector.error('Data-plane error', {
      error: message,
      status,
      stack: err.stack,
    });

    res.status(status).json({ error: message });
  }
);

// 404 handler
app.use((_req, res) => {
  res.status(404).json({ error: 'Not Found' });
});

// Initialize and start server
async function start() {
  try {
    console.log('[DATA_PLANE] Starting data-plane server...');

    // Connect to Redis
    await redisQueue.connect();
    console.log('[DATA_PLANE] Connected to Redis');

    // Connect cache service
    await cacheService.connect();
    console.log('[DATA_PLANE] Connected cache service');

    // Initialize Redis pub/sub for event broadcasting
    await redisQueue.initializePubSub();
    console.log('[DATA_PLANE] Initialized Redis pub/sub');

    // Connect to firehose when enabled (default true for standalone data-plane)
    if (process.env.FIREHOSE_ENABLED !== 'false') {
      await firehoseClient.connect(0, 1);
      console.log('[DATA_PLANE] Connected to firehose');
    }

    // Start background Redis stream consumer loop when enabled
    let isShuttingDown = false;
    if (process.env.TYPESCRIPT_WORKERS_ENABLED !== 'false') {
      const consumerId = 'data-plane-worker-0';
      (async () => {
        while (!isShuttingDown) {
          try {
            const events = await redisQueue.consume(consumerId, 100);
            for (const event of events) {
              try {
                if (event.type === 'commit') {
                  await eventProcessor.processCommit(event.data);
                } else if (event.type === 'identity') {
                  await eventProcessor.processIdentity(event.data);
                } else if (event.type === 'account') {
                  await eventProcessor.processAccount(event.data);
                } else if (event.type === 'sync') {
                  await eventProcessor.processSync(event.data);
                }
                if (
                  event.type === 'commit' ||
                  event.type === 'identity' ||
                  event.type === 'account'
                ) {
                  redisQueue.incrementClusterMetric(
                    event.type === 'commit'
                      ? '#commit'
                      : event.type === 'identity'
                        ? '#identity'
                        : '#account'
                  );
                }
                await redisQueue.ack(event.messageId);
              } catch (error) {
                console.error(
                  '[DATA_PLANE] Error processing %s event:',
                  event.type,
                  error
                );
                await redisQueue.ack(event.messageId);
              }
            }
          } catch (error) {
            if (!isShuttingDown) {
              console.error('[DATA_PLANE] Consumer loop error:', error);
              await new Promise((resolve) => setTimeout(resolve, 500));
            }
          }
        }
      })();
      console.log('[DATA_PLANE] Started Redis stream consumer loop');
    }

    // Start HTTP server
    const port = parseInt(process.env.DATA_PLANE_PORT || '5001', 10);
    const httpServer = createServer(app);

    httpServer.listen(port, '0.0.0.0', () => {
      console.log(`[DATA_PLANE] Server listening on port ${port}`);
      logCollector.success(`Data-plane server started on port ${port}`);
    });

    // Graceful shutdown
    const shutdown = async () => {
      console.log('[DATA_PLANE] Shutting down gracefully...');
      isShuttingDown = true;

      firehoseClient.disconnect();
      await cacheService.disconnect();
      await redisQueue.disconnect();

      httpServer.close(() => {
        console.log('[DATA_PLANE] Server closed');
        process.exit(0);
      });

      // Force exit after 10 seconds
      setTimeout(() => {
        console.error('[DATA_PLANE] Forced shutdown after timeout');
        process.exit(1);
      }, 10000);
    };

    process.on('SIGTERM', shutdown);
    process.on('SIGINT', shutdown);
  } catch (error) {
    console.error('[DATA_PLANE] Failed to start:', error);
    logCollector.error('Data-plane startup failed', { error });
    process.exit(1);
  }
}

// Start server if running directly
const isDirectRun =
  Boolean(process.argv[1]) &&
  path.resolve(fileURLToPath(import.meta.url)) ===
    path.resolve(process.argv[1]);
if (isDirectRun) {
  start();
}

export { app, start };
