'use strict';

const Fastify = require('fastify');
const { randomUUID } = require('node:crypto');
const { monitorEventLoopDelay, performance } = require('node:perf_hooks');
const PAYLOAD = Buffer.alloc(1024, 0x78);
const LOG_LEVELS = new Set(['trace', 'debug', 'info', 'warn', 'error', 'fatal', 'silent']);
const TRACE_ROOT = /(?:^|;)\s*Root=(1-[0-9a-f]{8}-[0-9a-f]{24})(?=;|$)/i;

function albTraceRoot(header) {
  if (typeof header !== 'string' || header.length > 512) return null;
  return TRACE_ROOT.exec(header)?.[1].toLowerCase() ?? null;
}

function errorMetadata(error) {
  return { type: error?.name, code: error?.code };
}

function buildServer({
  logLevel = process.env.LOG_LEVEL || 'info',
  logStream,
  metricsEnabled = process.env.INFLIGHT_METRICS_ENABLED === '1',
  metricsStream = process.stdout,
  diagnosticsEnabled = process.env.DIAGNOSTICS_ENABLED === '1',
  diagnosticsStream = metricsStream,
  metricsIntervalMs = 5000,
  slowRequestMs = Number(process.env.SLOW_REQUEST_MS ?? 1000),
  maxSlowLogsPerInterval = 10,
  maxAbortLogsPerInterval = 10,
} = {}) {
  if (!LOG_LEVELS.has(logLevel)) {
    throw new Error(`LOG_LEVEL must be one of: ${[...LOG_LEVELS].join(', ')}`);
  }
  if (!Number.isFinite(slowRequestMs) || slowRequestMs < 0) {
    throw new Error('SLOW_REQUEST_MS must be a non-negative finite number');
  }
  for (const [name, limit] of [
    ['maxSlowLogsPerInterval', maxSlowLogsPerInterval],
    ['maxAbortLogsPerInterval', maxAbortLogsPerInterval],
  ]) {
    if (!Number.isInteger(limit) || limit < 0) {
      throw new Error(`${name} must be a non-negative integer`);
    }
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
  if (diagnosticsEnabled) app.decorateRequest('abortedBeforeFinish', false);

  app.addHook('onRequest', async (request, reply) => {
    reply.header('x-request-id', request.id);
  });

  if (diagnosticsEnabled) {
    app.addHook('onRequest', async (request, reply) => {
      if (request.raw.url?.split('?')[0] !== '/healthz') return;

      const started = performance.now();
      const traceRoot = albTraceRoot(request.headers['x-amzn-trace-id']);
      diagnosticsStream.write(`${JSON.stringify({
        kind: 'healthz_start', time: new Date().toISOString(), reqId: request.id, traceRoot,
      })}\n`);

      let ended = false;
      const end = (outcome) => {
        if (ended) return;
        ended = true;
        diagnosticsStream.write(`${JSON.stringify({
          kind: 'healthz_end', time: new Date().toISOString(), reqId: request.id, traceRoot,
          outcome, statusCode: reply.statusCode,
          durationMs: Math.round((performance.now() - started) * 100) / 100,
        })}\n`);
      };
      reply.raw.once('finish', () => end('finished'));
      reply.raw.once('close', () => end('closed'));
    });
  }

  if (metricsEnabled || diagnosticsEnabled) {
    let current = 0;
    let peak = 0;
    let metricsTimer;
    let slowRequests = 0;
    let slowLogsSuppressed = 0;
    let slowLogsRemaining = maxSlowLogsPerInterval;
    let abortedRequests = 0;
    let abortedLogsSuppressed = 0;
    let abortLogsRemaining = maxAbortLogsPerInterval;
    const eventLoopDelay = diagnosticsEnabled ? monitorEventLoopDelay({ resolution: 20 }) : null;

    const emitMetrics = () => {
      const record = { kind: 'inflight', current, peak };
      if (eventLoopDelay) {
        record.eventLoopLagP99Ms = eventLoopDelay.count > 0
          ? Math.round(eventLoopDelay.percentile(99) / 10000) / 100
          : null;
        record.eventLoopLagMaxMs = eventLoopDelay.count > 0
          ? Math.round(eventLoopDelay.max / 10000) / 100
          : null;
        record.slowRequests = slowRequests;
        record.slowLogsSuppressed = slowLogsSuppressed;
        record.abortedRequests = abortedRequests;
        record.abortedLogsSuppressed = abortedLogsSuppressed;
      }
      metricsStream.write(`${JSON.stringify(record)}\n`);
      peak = current;
      if (eventLoopDelay) {
        eventLoopDelay.reset();
        slowRequests = 0;
        slowLogsSuppressed = 0;
        slowLogsRemaining = maxSlowLogsPerInterval;
        abortedRequests = 0;
        abortedLogsSuppressed = 0;
        abortLogsRemaining = maxAbortLogsPerInterval;
      }
    };

    app.addHook('onRequest', async (request, reply) => {
      const path = request.raw.url?.split('?')[0];
      if (path === '/healthz') return;
      const pingStarted = diagnosticsEnabled && request.method === 'GET' && path === '/api/ping'
        ? performance.now() : null;

      current++;
      peak = Math.max(peak, current);

      let finished = false;
      const finish = () => {
        if (finished) return;
        finished = true;
        current--;
      };
      reply.raw.once('finish', finish);
      reply.raw.once('close', () => {
        if (finished) return;
        const aborted = !reply.raw.writableFinished;
        finish();
        if (!aborted || pingStarted === null) return;

        request.abortedBeforeFinish = true;
        abortedRequests++;
        if (abortLogsRemaining === 0) {
          abortedLogsSuppressed++;
          return;
        }
        abortLogsRemaining--;
        diagnosticsStream.write(`${JSON.stringify({
          kind: 'aborted_request', time: new Date().toISOString(), reqId: request.id,
          traceRoot: albTraceRoot(request.headers['x-amzn-trace-id']),
          route: '/api/ping',
          elapsedMs: Math.round((performance.now() - pingStarted) * 100) / 100,
        })}\n`);
      });
    });

    app.addHook('onReady', async () => {
      eventLoopDelay?.enable();
      metricsTimer = setInterval(emitMetrics, metricsIntervalMs);
      metricsTimer.unref();
    });

    app.addHook('onClose', async () => {
      clearInterval(metricsTimer);
      emitMetrics();
      eventLoopDelay?.disable();
    });

    if (diagnosticsEnabled) {
      app.addHook('onResponse', async (request, reply) => {
        if (request.abortedBeforeFinish || request.routeOptions.url !== '/api/ping'
          || reply.elapsedTime < slowRequestMs) return;
        slowRequests++;
        if (slowLogsRemaining === 0) {
          slowLogsSuppressed++;
          return;
        }
        slowLogsRemaining--;
        diagnosticsStream.write(`${JSON.stringify({
          kind: 'slow_request', time: new Date().toISOString(), reqId: request.id,
          traceRoot: albTraceRoot(request.headers['x-amzn-trace-id']),
          route: '/api/ping', statusCode: reply.statusCode,
          durationMs: Math.round(reply.elapsedTime * 100) / 100,
        })}\n`);
      });
    }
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
