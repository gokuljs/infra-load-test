'use strict';

const assert = require('node:assert/strict');
const { spawn } = require('node:child_process');
const http = require('node:http');
const path = require('node:path');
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

async function withServer(statusCode, callback) {
  const server = http.createServer((_request, response) => {
    setTimeout(() => {
      response.writeHead(statusCode);
      response.end('ok');
    }, 20);
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  try {
    await callback(`http://127.0.0.1:${server.address().port}/api/ping`);
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
}

test('fixed concurrency runs for a duration and reports actual in-flight requests', async () => {
  await withServer(200, async (url) => {
    const result = await runLoadTest(url, ['--duration', '1', '--concurrency', '3']);
    assert.equal(result.code, 0, result.stderr);
    assert.match(result.stdout, /maximum throughput for 1s/);
    assert.match(result.stdout, /Peak client requests in flight: 3/);
    assert.match(result.stdout, /Failed: 0/);
    assert.match(result.stdout, /p50=.*p95=.*p99=/);
  });
});

test('fixed concurrency fails when the service returns a non-2xx status', async () => {
  await withServer(503, async (url) => {
    const result = await runLoadTest(url, ['--duration', '1', '--concurrency', '2']);
    assert.equal(result.code, 1);
    assert.match(result.stdout, /HTTP statuses: \{"503":/);
  });
});

test('paced mode keeps its existing rate interface', async () => {
  await withServer(200, async (url) => {
    const result = await runLoadTest(url, ['--duration', '1', '--rate', '5']);
    assert.equal(result.code, 0, result.stderr);
    assert.match(result.stdout, /up to 5 req\/s for 1s/);
    assert.match(result.stdout, /Skipped at concurrency limit: 0/);
  });
});
