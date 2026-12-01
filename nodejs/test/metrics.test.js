'use strict';

const assert = require('node:assert/strict');
const { Writable } = require('node:stream');
const test = require('node:test');
const { buildServer } = require('../server');

function captureMetrics() {
  const records = [];
  const stream = new Writable({
    write(chunk, _encoding, done) {
      const record = JSON.parse(chunk.toString());
      records.push(record);
      stream.emit('record', record);
      done();
    },
  });

  function waitFor(predicate) {
    const existing = records.find(predicate);
    if (existing) return Promise.resolve(existing);

    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        stream.off('record', onRecord);
        reject(new Error('Timed out waiting for an in-flight metric'));
      }, 1000);
      const onRecord = (record) => {
        if (!predicate(record)) return;
        clearTimeout(timer);
        stream.off('record', onRecord);
        resolve(record);
      };
      stream.on('record', onRecord);
    });
  }

  return { records, stream, waitFor };
}

test('in-flight metrics count simultaneous requests and reset after each interval', async (t) => {
  const metrics = captureMetrics();
  const app = buildServer({
    logLevel: 'silent',
    metricsEnabled: true,
    metricsIntervalMs: 20,
    metricsStream: metrics.stream,
  });
  let release;
  const held = new Promise((resolve) => { release = resolve; });
  let arrived = 0;
  let allArrived;
  const twoRequests = new Promise((resolve) => { allArrived = resolve; });

  app.get('/test/hold', async () => {
    arrived++;
    if (arrived === 2) allArrived();
    await held;
    return { ok: true };
  });
  t.after(async () => {
    release();
    await app.close();
  });

  const first = app.inject({ method: 'GET', url: '/test/hold' });
  const second = app.inject({ method: 'GET', url: '/test/hold' });
  await twoRequests;

  assert.deepEqual(await metrics.waitFor((record) => record.current === 2), {
    kind: 'inflight', current: 2, peak: 2,
  });
  release();
  await Promise.all([first, second]);
  await metrics.waitFor((record) => record.current === 0 && record.peak === 2);
  assert.deepEqual(await metrics.waitFor((record) => record.current === 0 && record.peak === 0), {
    kind: 'inflight', current: 0, peak: 0,
  });
});

test('health checks are excluded and disabled metrics emit nothing', async () => {
  const metrics = captureMetrics();
  const app = buildServer({
    logLevel: 'silent',
    metricsEnabled: true,
    metricsStream: metrics.stream,
  });
  await app.inject({ method: 'GET', url: '/healthz' });
  await app.close();
  assert.deepEqual(metrics.records, [{ kind: 'inflight', current: 0, peak: 0 }]);

  const disabled = captureMetrics();
  const secondApp = buildServer({
    logLevel: 'silent',
    metricsEnabled: false,
    metricsStream: disabled.stream,
  });
  await secondApp.inject({ method: 'GET', url: '/api/ping' });
  await secondApp.close();
  assert.deepEqual(disabled.records, []);
});

test('closing an unfinished response decrements once even if it later finishes', async (t) => {
  const metrics = captureMetrics();
  const app = buildServer({
    logLevel: 'silent',
    metricsEnabled: true,
    metricsIntervalMs: 20,
    metricsStream: metrics.stream,
  });
  let release;
  const held = new Promise((resolve) => { release = resolve; });
  let arrived;
  const requestArrived = new Promise((resolve) => { arrived = resolve; });
  let rawResponse;
  app.get('/test/abort', async (_request, reply) => {
    rawResponse = reply.raw;
    arrived();
    await held;
    return { ok: true };
  });
  t.after(async () => {
    release();
    await app.close();
  });

  const response = app.inject({ method: 'GET', url: '/test/abort' });
  const responseRejected = assert.rejects(response, { code: 'LIGHT_ECONNRESET' });
  await requestArrived;
  rawResponse.emit('close');
  await metrics.waitFor((record) => record.current === 0 && record.peak === 1);
  release();
  await responseRejected;
  rawResponse.emit('finish');
  await metrics.waitFor((record) => record.current === 0 && record.peak === 0);
});

test('diagnostic interval metrics include event-loop delay and log counts', async () => {
  const metrics = captureMetrics();
  const app = buildServer({
    logLevel: 'silent', metricsEnabled: true, diagnosticsEnabled: true,
    metricsIntervalMs: 50, metricsStream: metrics.stream, diagnosticsStream: metrics.stream,
  });
  try {
    await app.inject({ method: 'GET', url: '/api/ping' });
    const record = await metrics.waitFor((item) => item.kind === 'inflight' && item.eventLoopLagP99Ms !== null);
    assert.ok(record.eventLoopLagP99Ms >= 0);
    assert.ok(record.eventLoopLagMaxMs >= record.eventLoopLagP99Ms);
    assert.equal(record.slowRequests, 0);
    assert.equal(record.slowLogsSuppressed, 0);
    assert.equal(record.abortedRequests, 0);
    assert.equal(record.abortedLogsSuppressed, 0);
  } finally {
    await app.close();
  }
});
