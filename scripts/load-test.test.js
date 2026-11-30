'use strict';

const assert = require('node:assert/strict');
const { spawn } = require('node:child_process');
const http = require('node:http');
const path = require('node:path');
const { performance } = require('node:perf_hooks');
const { test } = require('node:test');

const script = path.join(__dirname, 'load-test.js');

function runLoadTest(url, args) {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [script, url, ...args]);
    let stdout = '';
    let stderr = '';

    child.stdout.on('data', (chunk) => { stdout += chunk; });
    child.stderr.on('data', (chunk) => { stderr += chunk; });
    child.once('error', reject);
    child.once('close', (code) => resolve({ code, stdout, stderr }));
  });
}

async function withCustomServer(handler, callback) {
  const server = http.createServer(handler);
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  try {
    await callback(`http://127.0.0.1:${server.address().port}/api/ping`);
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
}

async function withServer(statusCode, callback) {
  await withCustomServer((_request, response) => {
    setTimeout(() => {
      response.writeHead(statusCode);
      response.end('ok');
    }, 20);
  }, callback);
}

test('fixed concurrency runs for a duration and reports actual in-flight requests', async () => {
  await withServer(200, async (url) => {
    const result = await runLoadTest(url, ['--duration', '1', '--concurrency', '3']);
    assert.equal(result.code, 0, result.stderr);
    assert.match(result.stdout, /maximum throughput for 1s/);
    assert.match(result.stdout, /Peak client requests in flight: 3/);
    assert.match(result.stdout, /Failed: 0/);
    assert.match(result.stdout, /p50=.*p95=.*p99=/);
    assert.match(result.stdout, /Latency, successful responses: p50=.*p95=.*p99=/);
    assert.match(result.stdout, /Destination IPs, successful responses: \{"127\.0\.0\.1":\d+\}/);
    assert.match(result.stdout, /Destination IPs, failed attempts: \{\}/);
  });
});

test('fixed concurrency fails when the service returns a non-2xx status', async () => {
  await withServer(503, async (url) => {
    const result = await runLoadTest(url, ['--duration', '1', '--concurrency', '2']);
    assert.equal(result.code, 1);
    assert.match(result.stdout, /HTTP statuses: \{"503":/);
    assert.match(result.stdout, /Failure details: \{"HTTP_503@response":/);
  });
});

test('ramp-up spreads client concurrency and reports ramp and hold separately', async () => {
  let firstRequestAt;
  let active = 0;
  let earlyPeak = 0;
  await withCustomServer((_request, response) => {
    const now = performance.now();
    firstRequestAt ??= now;
    active++;
    if (now - firstRequestAt < 300) earlyPeak = Math.max(earlyPeak, active);
    setTimeout(() => {
      response.end('ok');
      active--;
    }, 200);
  }, async (url) => {
    const result = await runLoadTest(url, ['--duration', '6', '--concurrency', '20', '--ramp-up', '2']);
    assert.equal(result.code, 0, result.stderr);
    assert.match(result.stdout, /maximum throughput for 6s \(2s ramp, 4s hold\)/);
    assert.match(result.stdout, /Peak client requests in flight: 20/);
    assert.match(result.stdout, /Ramp target: 20\/20 workers started \| full concurrency reached after/);
    assert.doesNotMatch(result.stderr, /INVALID RAMP/);
    assert.match(result.stdout, /last 5s: \d+ success \(\d+\.\d+ successful req\/s\)/);
    assert.match(result.stdout, /Ramp phase \(by request start\): \d+ completed \| \d+ success \| 0 failed \| \d+\.\d+ successful req\/s \| success latency p50=.*p99=/);
    assert.match(result.stdout, /Hold phase \(by request start\): \d+ completed \| \d+ success \| 0 failed \| \d+\.\d+ successful req\/s \| success latency p50=.*p99=/);
    assert.ok(earlyPeak < 10, `Ramp began with ${earlyPeak} concurrent server requests`);
  });
});

test('connection refusal is reported as a TCP connect failure', async () => {
  const server = http.createServer();
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const port = server.address().port;
  await new Promise((resolve) => server.close(resolve));
  const result = await runLoadTest(`http://127.0.0.1:${port}/api/ping`, ['--duration', '1', '--concurrency', '1']);
  assert.equal(result.code, 1);
  assert.match(result.stdout, /Network errors: \{"ECONNREFUSED":/);
  assert.match(result.stdout, /Failure details: \{"ECONNREFUSED@connect":/);
  assert.match(result.stdout, /Destination IPs, failed attempts: \{"127\.0\.0\.1":\d+\}/);
  assert.match(result.stdout, /First TCP connection failures: \[\{"time":"[^"]+","failure":"ECONNREFUSED@connect","destination":"127\.0\.0\.1"\}/);
  assert.match(result.stdout, /TCP attempt failures by IP: \{"127\.0\.0\.1\|ECONNREFUSED":\d+\}/);
  assert.match(result.stdout, /First TCP attempt failures by IP: \[\{"time":"[^"]+","ip":"127\.0\.0\.1","failure":"ECONNREFUSED"\}/);
});

test('hostname connection failures retain the attempted IP', async () => {
  const server = http.createServer();
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const port = server.address().port;
  await new Promise((resolve) => server.close(resolve));
  const result = await runLoadTest(`http://localhost:${port}/api/ping`, ['--duration', '1', '--concurrency', '1']);
  assert.equal(result.code, 1);
  const line = result.stdout.split('\n').find((entry) => entry.startsWith('Destination IPs, failed attempts: '));
  const destinations = JSON.parse(line.slice('Destination IPs, failed attempts: '.length));
  assert.ok(Object.keys(destinations).some((key) => key.includes('127.0.0.1') || key.includes('::1')));
  assert.ok(!('unresolved' in destinations));
  const perIPLine = result.stdout.split('\n').find((entry) => entry.startsWith('TCP attempt failures by IP: '));
  const perIPFailures = JSON.parse(perIPLine.slice('TCP attempt failures by IP: '.length));
  assert.ok(Object.keys(perIPFailures).some((key) => key.startsWith('127.0.0.1|') || key.startsWith('::1|')));
});

test('client deadline is distinguished from operating-system timeouts', async () => {
  await withCustomServer((_request, response) => {
    response.writeHead(200);
    response.write('partial');
  }, async (url) => {
    const result = await runLoadTest(url, ['--duration', '1', '--concurrency', '1']);
    assert.equal(result.code, 1);
    assert.match(result.stdout, /Network errors: \{"ETIMEDOUT":1\}/);
    assert.match(result.stdout, /Failure details: \{"ETIMEDOUT@body\(script\)":1\}/);
    assert.match(result.stdout, /Destination IPs, failed attempts: \{"127\.0\.0\.1":1\}/);
    assert.match(result.stdout, /Latency, successful responses: p50=n\/ams/);
    assert.match(result.stdout, /\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{3}Z \| .*client event-loop lag p99/);
  });
});

test('ramp-up rejects paced mode and a ramp that consumes the whole run', async () => {
  const url = 'http://127.0.0.1:1/api/ping';
  const paced = await runLoadTest(url, ['--duration', '2', '--rate', '1', '--ramp-up', '1']);
  assert.equal(paced.code, 1);
  assert.match(paced.stderr, /only available in fixed-concurrency duration mode/);
  const noHold = await runLoadTest(url, ['--duration', '2', '--concurrency', '2', '--ramp-up', '2']);
  assert.equal(noHold.code, 1);
  assert.match(noHold.stderr, /less than --duration/);
});

test('paced mode keeps its existing rate interface', async () => {
  await withServer(200, async (url) => {
    const result = await runLoadTest(url, ['--duration', '1', '--rate', '5']);
    assert.equal(result.code, 0, result.stderr);
    assert.match(result.stdout, /up to 5 req\/s for 1s/);
    assert.match(result.stdout, /Skipped at concurrency limit: 0/);
  });
});
