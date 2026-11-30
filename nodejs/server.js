'use strict';

const Fastify = require('fastify');
const { randomUUID } = require('node:crypto');
const PAYLOAD = Buffer.alloc(1024, 0x78);
const LOG_LEVELS = new Set(['trace', 'debug', 'info', 'warn', 'error', 'fatal', 'silent']);

function errorMetadata(error) {
  return { type: error?.name, code: error?.code };
}

function buildServer({
  logLevel = process.env.LOG_LEVEL || 'info',
  logStream,
  metricsEnabled = process.env.INFLIGHT_METRICS_ENABLED === '1',
  metricsStream = process.stdout,
  metricsIntervalMs = 5000,
} = {}) {
  if (!LOG_LEVELS.has(logLevel)) {
    throw new Error(`LOG_LEVEL must be one of: ${[...LOG_LEVELS].join(', ')}`);
  }

  const app = Fastify({
    logger: {
      level: logLevel,
      stream: logStream,
      // Parser errors can contain raw HTTP packets, messages, and stacks.
      serializers: { err: errorMetadata },
    },
    // Default logs can include raw URLs and error messages containing input.
    logController: new Fastify.LogController({ disableRequestLogging: true }),
    requestIdHeader: false,
    genReqId: () => randomUUID(),
  });

  app.decorateRequest('logError', null);

  app.addHook('onRequest', async (request, reply) => {
    reply.header('x-request-id', request.id);
  });

  if (metricsEnabled) {
    let current = 0;
    let peak = 0;
    let metricsTimer;

    const emitMetrics = () => {
      metricsStream.write(`${JSON.stringify({ kind: 'inflight', current, peak })}\n`);
      peak = current;
    };

    app.addHook('onRequest', async (request, reply) => {
      if (request.raw.url?.split('?')[0] === '/healthz') return;

      current++;
      peak = Math.max(peak, current);

      let finished = false;
      const finish = () => {
        if (finished) return;
        finished = true;
        current--;
      };
      reply.raw.once('finish', finish);
      reply.raw.once('close', finish);
    });

    app.addHook('onReady', async () => {
      metricsTimer = setInterval(emitMetrics, metricsIntervalMs);
      metricsTimer.unref();
    });

    app.addHook('onClose', async () => {
      clearInterval(metricsTimer);
      emitMetrics();
    });
  }

  app.addHook('onError', async (request, _reply, error) => {
    request.logError = errorMetadata(error);
  });

  app.addHook('onResponse', async (request, reply) => {
    const level = reply.statusCode >= 500 ? 'error' : reply.statusCode >= 400 ? 'warn' : 'info';
    request.log[level]({
      method: request.method,
      // Use the registered route template, excluding query values and path parameters.
      route: request.routeOptions.url ?? null,
      statusCode: reply.statusCode,
      responseTime: reply.elapsedTime,
      ...(request.logError && { error: request.logError }),
    }, 'request completed');
  });

  app.get('/healthz', async () => ({ status: 'ok' }));
  app.get('/api/ping', async (_request, reply) => {
    return reply.type('text/plain').send('pong');
  });
  app.get('/api/json', async () => ({ message: 'ok' }));
  app.get('/api/payload', async (_request, reply) => {
    return reply.type('application/octet-stream').send(PAYLOAD);
  });
  app.post('/api/echo', {
    bodyLimit: 64 * 1024,
    schema: {
      body: { type: 'object', additionalProperties: true },
    },
  }, async (request) => request.body);

  return app;
}

async function start() {
  const host = process.env.HOST || '127.0.0.1';
  const port = Number(process.env.PORT ?? 3000);
  if (!Number.isInteger(port) || port < 1 || port > 65535) {
    throw new Error('PORT must be an integer between 1 and 65535');
  }

  const app = buildServer();
  try {
    await app.listen({ host, port });
  } catch (error) {
    await app.close();
    throw error;
  }

  const shutdown = () => {
    process.off('SIGINT', shutdown);
    process.off('SIGTERM', shutdown);
    app.close().catch((error) => {
      app.log.error({ err: error }, 'server shutdown failed');
      process.exitCode = 1;
    });
  };
  process.once('SIGINT', shutdown);
  process.once('SIGTERM', shutdown);
}

if (require.main === module) {
  start().catch((error) => {
    console.error(error);
    process.exitCode = 1;
  });
}

module.exports = { buildServer };
