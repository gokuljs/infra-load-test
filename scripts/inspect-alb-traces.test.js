'use strict';

const assert = require('node:assert/strict');
const { spawnSync } = require('node:child_process');
const { mkdtemp, mkdir, rm, writeFile } = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const { test } = require('node:test');
const { gzipSync } = require('node:zlib');

const script = path.join(__dirname, 'inspect-alb-traces.js');
const root1 = 'Root=1-692f40e0-aaaaaaaaaaaaaaaaaaaaaaaa';
const root2 = 'Root=1-692f40e1-bbbbbbbbbbbbbbbbbbbbbbbb';

function accessLine(root, options = {}) {
  return [
    'http', options.responseTime || '2026-12-01T20:14:17.124Z',
    'app/test/123456', '10.0.0.1:1234', options.target || '172.31.1.2:3000',
    '0.001', '9.991', '-1', options.elbStatus || '460', options.targetStatus || '-',
    '150', '0', '"GET http://example.test/api/ping HTTP/1.1"', '"Node test client"',
    '-', '-', 'arn:aws:elasticloadbalancing:us-east-1:123:targetgroup/test/123',
    `"Self=1-692f40e0-cccccccccccccccccccccccc;${root}"`, '"-"', '"-"',
    '0', options.requestCreated || '2026-12-01T20:14:07.132Z', '"forward"',
  ].join(' ');
}

test('correlates sampled failures with nested gzipped ALB logs and skips health logs', async () => {
  const temp = await mkdtemp(path.join(os.tmpdir(), 'alb-trace-test-'));
  try {
    const logs = path.join(temp, 'logs');
    const dated = path.join(logs, 'AWSLogs', '123', 'elasticloadbalancing', 'us-east-1', '2026', '12', '01');
    await mkdir(dated, { recursive: true });
    const worker = path.join(temp, 'worker-1.log');
    await writeFile(worker, [
      'End: 2026-12-01T20:14:17.200Z',
      `First ALB-traced failures: ${JSON.stringify([
        { time: '2026-12-01T20:14:17.140Z', root: root1, failure: 'ETIMEDOUT@headers(script)', destination: '34.1.2.3', reusedSocket: true, elapsedMs: { requestFlushed: 1.2, completed: 10000.1 } },
        { time: '2026-12-01T20:14:18.140Z', root: root2, failure: 'ETIMEDOUT@headers(script)', destination: '34.1.2.4', reusedSocket: true },
      ])}`,
    ].join('\n'));
    await writeFile(path.join(dated, '123_elasticloadbalancing_us-east-1_app.test.log.gz'),
      gzipSync(`${'x'.repeat(70_000)}\n${accessLine(root1)}\n`));
    await writeFile(path.join(dated, 'health_check_log_123.log.gz'),
      gzipSync(`${accessLine(root2)}\n`));

    const result = spawnSync(process.execPath, [script, worker, logs], { encoding: 'utf8' });
    assert.equal(result.status, 0, result.stderr);
    assert.match(result.stdout, /ALB access-log files scanned: 1/);
    assert.match(result.stdout, /destination 34\.1\.2\.3/);
    assert.match(result.stdout, /Client elapsed ms: \{"requestFlushed":1\.2,"completed":10000\.1\}/);
    assert.match(result.stdout, /request created 2026-12-01T20:14:07\.132Z \| response time 2026-12-01T20:14:17\.124Z \| target 172\.31\.1\.2:3000/);
    assert.match(result.stdout, /ELB status 460 \| target status - \| request\/target\/response processing 0\.001\/9\.991\/-1 s/);
    assert.match(result.stdout, /Matched samples: 1 \| Unmatched samples: 1/);
    assert.match(result.stdout, /best-effort basis/);
  } finally {
    await rm(temp, { recursive: true, force: true });
  }
});

test('explains when the worker log lacks --alb-trace output', async () => {
  const temp = await mkdtemp(path.join(os.tmpdir(), 'alb-trace-test-'));
  try {
    const worker = path.join(temp, 'worker.log');
    await writeFile(worker, 'Failed: 18\n');
    const result = spawnSync(process.execPath, [script, worker, temp], { encoding: 'utf8' });
    assert.equal(result.status, 1);
    assert.match(result.stderr, /Run load-test\.js with --alb-trace/);
  } finally {
    await rm(temp, { recursive: true, force: true });
  }
});
