'use strict';

const http = require('node:http');
const https = require('node:https');
const { performance } = require('node:perf_hooks');
const { setTimeout: sleep } = require('node:timers/promises');
const { parseArgs } = require('node:util');

const usage = [
  'Usage: node scripts/load-test.js <url> [requests=1000000] [concurrency=50]',
  '       node scripts/load-test.js <url> --duration <seconds> --rate <requests/sec> [--concurrency 50]',
  '       node scripts/load-test.js <url> --duration <seconds> --concurrency <requests in flight>',
  'Paced mode uses whole seconds and a rate from 1 to 1000 requests/sec.',
].join('\n');

async function main() {
  const [target, ...args] = process.argv.slice(2);
  if (!target || target === '--help' || (args.length === 1 && args[0] === '--help')) {
    console.log(usage);
    process.exitCode = target ? 0 : 1;
    return;
  }

  const url = new URL(target);
  if (!['http:', 'https:'].includes(url.protocol)) {
    throw new Error('Use an HTTP(S) URL.');
  }

  const optionMode = args.some((arg) => arg.startsWith('--'));
  const [countArg = '1000000', concurrencyArg = '50'] = args;
  let total = Number(countArg);
  let concurrency = Number(concurrencyArg);
  let duration;
  let rate;
  if (optionMode) {
    const { values } = parseArgs({
      args,
      options: {
        duration: { type: 'string' },
        rate: { type: 'string' },
        concurrency: { type: 'string', default: '50' },
      },
    });
    duration = Number(values.duration);
    concurrency = Number(values.concurrency);
    if (!Number.isSafeInteger(duration) || duration < 1) {
      throw new Error('Provide --duration in whole seconds.');
    }
    if (values.rate !== undefined) {
      rate = Number(values.rate);
      if (!Number.isSafeInteger(rate) || rate < 1 || rate > 1000) {
        throw new Error('Provide --rate from 1 to 1000 requests/sec.');
      }
      total = rate * duration;
    }
  }
  if ((rate !== undefined || !optionMode) && (!Number.isSafeInteger(total) || total < 1)) {
    throw new Error('Use a positive integer for requests.');
  }
  if (!Number.isSafeInteger(concurrency) || concurrency < 1) {
    throw new Error('Use positive integers for requests and concurrency.');
  }
  if (rate !== undefined || !optionMode) concurrency = Math.min(concurrency, total);

  const client = url.protocol === 'https:' ? https : http;
  const agent = new client.Agent({ keepAlive: true, maxSockets: concurrency });
  let latencies = new Float64Array(optionMode && rate === undefined ? 4096 : total);
  const statuses = {};
  const errors = {};
  let started = 0;
  let completed = 0;
  let succeeded = 0;
  let skipped = 0;
  let inFlight = 0;
  let peakInFlight = 0;
  let stopping = false;
  const begin = performance.now();

  function get() {
    return new Promise((resolve, reject) => {
      const req = client.get(url, { agent }, (res) => {
        res.resume(); // Consume the body so the connection can be reused.
        res.once('end', () => resolve(res.statusCode));
        res.once('error', reject);
      });
      const timeout = setTimeout(() => {
        req.destroy(Object.assign(new Error('Request timed out'), { code: 'ETIMEDOUT' }));
      }, 10000);
      req.once('close', () => clearTimeout(timeout));
      req.once('error', reject);
    });
  }

  async function attempt() {
    started++;
    inFlight++;
    peakInFlight = Math.max(peakInFlight, inFlight);
    const before = performance.now();
    try {
      const status = await get();
      statuses[status] = (statuses[status] || 0) + 1;
      if (status >= 200 && status < 300) succeeded++;
    } catch (error) {
      const code = error.code || 'UNKNOWN';
      errors[code] = (errors[code] || 0) + 1;
    }
    if (completed === latencies.length) {
      const expanded = new Float64Array(latencies.length * 2);
      expanded.set(latencies);
      latencies = expanded;
    }
    latencies[completed++] = performance.now() - before;
    inFlight--;
  }

  async function worker() {
    while (!stopping && started < total) await attempt();
  }

  async function durationWorker() {
    const deadline = begin + duration * 1000;
    while (!stopping && performance.now() < deadline) await attempt();
  }

  async function runPaced() {
    const spacing = 1000 / rate;
    const deadline = begin + duration * 1000;
    const pending = new Set();
    let nextRequest = begin;

    while (!stopping && started < total) {
      const now = performance.now();
      if (now >= deadline) break;
      if (now < nextRequest) {
        await sleep(Math.ceil(Math.min(nextRequest, deadline) - now));
        continue;
      }

      // A delayed timer or a busy client never queues a burst for later.
      nextRequest = now + spacing;
      if (pending.size >= concurrency) {
        skipped++;
        continue;
      }
      const request = attempt().finally(() => pending.delete(request));
      pending.add(request);
    }
    await Promise.all(pending);
  }

  const stop = () => {
    stopping = true;
    console.log('\nStopping new requests; waiting for in-flight requests to finish.');
  };
  process.once('SIGINT', stop);
  console.log(`Start: ${new Date().toISOString()}`);
  const workload = rate !== undefined
    ? `up to ${rate} req/s for ${duration}s`
    : optionMode ? `maximum throughput for ${duration}s` : `${total} requests`;
  console.log(`GET ${url.href} | ${workload} | concurrency ${concurrency} | timeout 10s`);
  let lastCompleted = 0;
  let lastTime = begin;
  const progress = setInterval(() => {
    const now = performance.now();
    const rps = (completed - lastCompleted) / ((now - lastTime) / 1000);
    const count = optionMode ? completed : `${completed}/${total}`;
    console.log(`${count} completed | ${rps.toFixed(1)} req/s | ${completed - succeeded} failed | ${inFlight} in flight`);
    lastCompleted = completed;
    lastTime = now;
  }, 5000);

  try {
    if (rate !== undefined) {
      await runPaced();
    } else if (optionMode) {
      await Promise.all(Array.from({ length: concurrency }, durationWorker));
    } else {
      await Promise.all(Array.from({ length: concurrency }, worker));
    }
  } finally {
    clearInterval(progress);
    agent.destroy();
    process.removeListener('SIGINT', stop);
  }

  const seconds = (performance.now() - begin) / 1000;
  const sorted = latencies.subarray(0, completed).sort();
  const percentile = (p) => completed ? sorted[Math.ceil(p * completed) - 1].toFixed(2) : 'n/a';
  console.log(`End: ${new Date().toISOString()}`);
  console.log(`Completed: ${completed} | Success (2xx): ${succeeded} | Failed: ${completed - succeeded}`);
  console.log(`Duration: ${seconds.toFixed(2)}s | Average throughput: ${(completed / seconds).toFixed(1)} req/s`);
  if (rate !== undefined) console.log(`Skipped at concurrency limit: ${skipped}`);
  console.log(`Peak client requests in flight: ${peakInFlight}`);
  console.log(`Latency, all attempts: p50=${percentile(0.50)}ms p95=${percentile(0.95)}ms p99=${percentile(0.99)}ms`);
  console.log(`HTTP statuses: ${JSON.stringify(statuses)} | Network errors: ${JSON.stringify(errors)}`);
  process.exitCode = stopping ? 130 : completed > 0 && completed === succeeded ? 0 : 1;
}

main().catch((error) => {
  console.error(error.message);
  process.exitCode = 1;
});
