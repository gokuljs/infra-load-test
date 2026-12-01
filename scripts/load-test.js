'use strict';

const http = require('node:http');
const https = require('node:https');
const { randomBytes } = require('node:crypto');
const net = require('node:net');
const { monitorEventLoopDelay, performance } = require('node:perf_hooks');
const { setTimeout: sleep } = require('node:timers/promises');
const { parseArgs } = require('node:util');

const usage = [
  'Usage: node scripts/load-test.js <url> [requests=1000000] [concurrency=50]',
  '       node scripts/load-test.js <url> --duration <seconds> --rate <requests/sec> [--concurrency 50]',
  '       node scripts/load-test.js <url> --duration <seconds> --concurrency <requests in flight> [--ramp-up <seconds>]',
  'Add --alb-trace to duration mode to put a unique X-Amzn-Trace-Id on each request and sample failures.',
  'Paced mode uses whole seconds and a rate from 1 to 1000 requests/sec.',
  'Ramp-up is part of duration and is available only in fixed-concurrency duration mode.',
].join('\n');

// A fixed histogram avoids keeping one latency value per request during long tests.
const LATENCY_RESOLUTION = 10; // 0.1 millisecond buckets.
const MAX_LATENCY_MS = 20000;
const MAX_COUNTER_KEYS = 32;
const MAX_COUNTER_KEY_LENGTH = 512;
const MAX_FAILURE_SAMPLES = 8;
const MAX_TRACE_FAILURE_DETAILS = 16;
const MAX_TRACE_SAMPLES_PER_DETAIL = 8;
const MAX_ADDRESSES_PER_REQUEST = 8;

class LatencyHistogram {
  constructor() {
    this.buckets = new Uint32Array(MAX_LATENCY_MS * LATENCY_RESOLUTION + 1);
    this.count = 0;
  }

  add(milliseconds) {
    const index = Math.min(Math.floor(milliseconds * LATENCY_RESOLUTION), this.buckets.length - 1);
    this.buckets[index]++;
    this.count++;
  }

  percentile(fraction) {
    if (this.count === 0) return 'n/a';
    const rank = Math.ceil(fraction * this.count);
    let seen = 0;
    for (let index = 0; index < this.buckets.length; index++) {
      seen += this.buckets[index];
      if (seen >= rank) {
        return index === this.buckets.length - 1
          ? `>=${MAX_LATENCY_MS.toFixed(2)}`
          : (index / LATENCY_RESOLUTION).toFixed(2);
      }
    }
    throw new Error('Latency histogram count is inconsistent.');
  }
}

function countByKey(counts, key) {
  const boundedKey = String(key).slice(0, MAX_COUNTER_KEY_LENGTH);
  if (counts.has(boundedKey)) {
    counts.set(boundedKey, counts.get(boundedKey) + 1);
  } else if (counts.size < MAX_COUNTER_KEYS - 1) {
    counts.set(boundedKey, 1);
  } else {
    counts.set('OTHER', (counts.get('OTHER') || 0) + 1);
  }
}

function countsObject(counts) {
  return Object.fromEntries([...counts].sort(([left], [right]) => left.localeCompare(right)));
}

function attemptedIP(value) {
  if (typeof value !== 'string') return null;
  if (net.isIP(value)) return value;
  if (value.startsWith('[')) {
    const closing = value.indexOf(']');
    const ip = value.slice(1, closing);
    return net.isIP(ip) ? ip : null;
  }
  const ip = value.slice(0, value.lastIndexOf(':'));
  return net.isIP(ip) ? ip : null;
}

function destinationKey(addresses, stage) {
  const ips = [...new Set(addresses)].sort();
  if (ips.length > 0) return ips.join(',');
  return stage === 'queued' ? 'no socket assigned' : 'unresolved';
}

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
  let rampUp = 0;
  let albTrace = false;
  if (optionMode) {
    const { values } = parseArgs({
      args,
      options: {
        duration: { type: 'string' },
        rate: { type: 'string' },
        concurrency: { type: 'string', default: '50' },
        'ramp-up': { type: 'string' },
        'alb-trace': { type: 'boolean' },
      },
    });
    duration = Number(values.duration);
    concurrency = Number(values.concurrency);
    rampUp = Number(values['ramp-up'] ?? 0);
    albTrace = Boolean(values['alb-trace']);
    if (!Number.isSafeInteger(duration) || duration < 1) {
      throw new Error('Provide --duration in whole seconds.');
    }
    if (!Number.isSafeInteger(rampUp) || rampUp < 0 || rampUp >= duration) {
      throw new Error('Provide --ramp-up in whole seconds from 0 to less than --duration.');
    }
    if (values['ramp-up'] !== undefined && values.rate !== undefined) {
      throw new Error('--ramp-up is only available in fixed-concurrency duration mode.');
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
  // One random prefix per run avoids a crypto call on every request.
  const tracePrefix = albTrace ? randomBytes(8).toString('hex') : null;
  const agent = new client.Agent({ keepAlive: true, maxSockets: concurrency });
  const allLatency = new LatencyHistogram();
  const successLatency = new LatencyHistogram();
  const phaseSuccessLatency = {
    ramp: new LatencyHistogram(),
    hold: new LatencyHistogram(),
  };
  const statuses = new Map();
  const errors = new Map();
  const errorDetails = new Map();
  const windowErrorDetails = new Map();
  const successDestinations = new Map();
  const failureDestinations = new Map();
  const windowSuccessDestinations = new Map();
  const windowFailureDestinations = new Map();
  const tcpAttemptFailuresByIP = new Map();
  const windowTCPAttemptFailuresByIP = new Map();
  const failureSamples = [];
  const tcpAttemptFailureSamples = [];
  const traceFailureSamples = new Map();
  let traceFailureSamplesOmitted = 0;
  const phaseCounts = {
    ramp: { completed: 0, succeeded: 0 },
    hold: { completed: 0, succeeded: 0 },
  };
  let started = 0;
  let completed = 0;
  let succeeded = 0;
  let skipped = 0;
  let inFlight = 0;
  let peakInFlight = 0;
  let workersStarted = 0;
  let rampReachedAt;
  let socketConnects = 0;
  let reusedSockets = 0;
  let stopping = false;
  const begin = performance.now();
  const deadline = begin + duration * 1000;
  const rampEnd = begin + rampUp * 1000;
  const eventLoopDelay = monitorEventLoopDelay({ resolution: 20 });
  eventLoopDelay.enable();

  function recordTCPAttemptFailure(address, code) {
    const ip = attemptedIP(address) || 'unresolved';
    const failure = code || 'UNKNOWN';
    const key = `${ip}|${failure}`;
    countByKey(tcpAttemptFailuresByIP, key);
    countByKey(windowTCPAttemptFailuresByIP, key);
    if (tcpAttemptFailureSamples.length < MAX_FAILURE_SAMPLES) {
      tcpAttemptFailureSamples.push({ time: new Date().toISOString(), ip, failure });
    }
  }

  function traceRoot(sequence) {
    if (sequence > 0xffffffff) throw new Error('ALB trace request sequence exhausted.');
    const seconds = Math.floor(Date.now() / 1000).toString(16).padStart(8, '0');
    return `Root=1-${seconds}-${tracePrefix}${sequence.toString(16).padStart(8, '0')}`;
  }

  function recordTraceFailure(trace, failure, destination, stage) {
    if (!trace) return;
    let samples = traceFailureSamples.get(failure);
    if (!samples && traceFailureSamples.size < MAX_TRACE_FAILURE_DETAILS) {
      samples = [];
      traceFailureSamples.set(failure, samples);
    }
    if (!samples || samples.length >= MAX_TRACE_SAMPLES_PER_DETAIL) {
      traceFailureSamplesOmitted++;
      return;
    }
    const elapsedMs = {};
    for (const [event, time] of Object.entries(trace.events)) {
      elapsedMs[event] = Number((time - trace.startedAt).toFixed(1));
    }
    elapsedMs.completed = Number((performance.now() - trace.startedAt).toFixed(1));
    samples.push({
      time: new Date().toISOString(),
      root: trace.root,
      failure,
      stage,
      destination,
      reusedSocket: trace.reusedSocket,
      elapsedMs,
    });
  }

  function get(root, startedAt) {
    return new Promise((resolve, reject) => {
      let stage = 'queued';
      let scriptTimedOut = false;
      let settled = false;
      let timeout;
      let assignedSocket;
      let connectedIP;
      const trace = root ? { root, startedAt, reusedSocket: false, events: {} } : null;
      const resolvedIPs = new Set();
      const attemptedIPs = new Set();
      let observedTCPAttemptFailures = 0;
      const addIP = (set, value) => {
        const ip = attemptedIP(value);
        if (ip && set.size < MAX_ADDRESSES_PER_REQUEST) set.add(ip);
      };
      const destination = (error) => {
        if (connectedIP) return connectedIP;
        const automaticAttempts = assignedSocket?.autoSelectFamilyAttemptedAddresses;
        if (Array.isArray(automaticAttempts) && automaticAttempts.length > 0) {
          return destinationKey(automaticAttempts.slice(0, MAX_ADDRESSES_PER_REQUEST).map(attemptedIP).filter(Boolean), stage);
        }
        if (attemptedIPs.size > 0) return destinationKey(attemptedIPs, stage);
        const errorIP = attemptedIP(error?.address);
        if (errorIP) return errorIP;
        if (resolvedIPs.size === 1) return destinationKey(resolvedIPs, stage);
        const directIP = attemptedIP(url.hostname);
        if (directIP) return directIP;
        return destinationKey([], stage);
      };
      const finish = (callback, value) => {
        if (settled) return;
        settled = true;
        clearTimeout(timeout);
        callback(value);
      };
      const fail = (error) => {
        if (settled) return;
        const recorded = scriptTimedOut && error.code !== 'ETIMEDOUT'
          ? Object.assign(new Error('Request timed out'), { code: 'ETIMEDOUT' })
          : error;
        recorded.stage = stage;
        if (recorded.code === 'ETIMEDOUT') recorded.timeoutSource = scriptTimedOut ? 'script' : 'os';
        recorded.destination = destination(error);
        if (trace) recorded.trace = trace;
        if (stage === 'connect' && observedTCPAttemptFailures === 0) {
          const causes = Array.isArray(error.errors) ? error.errors : [error];
          let attributed = false;
          for (const cause of causes) {
            const ip = attemptedIP(cause.address);
            if (!ip) continue;
            recordTCPAttemptFailure(ip, cause.code || recorded.code);
            attributed = true;
          }
          if (!attributed) {
            const automaticAttempts = assignedSocket?.autoSelectFamilyAttemptedAddresses || [];
            const attempted = [...new Set([...attemptedIPs, ...automaticAttempts.map(attemptedIP).filter(Boolean)])];
            const ip = attempted.length === 1 ? attempted[0]
              : attempted.length === 0 && resolvedIPs.size === 1 ? [...resolvedIPs][0]
                : attempted.length === 0 ? attemptedIP(url.hostname)
                  : null;
            recordTCPAttemptFailure(ip, recorded.code);
          }
        }
        finish(reject, recorded);
      };
      const req = client.get(url, root ? { agent, headers: { 'X-Amzn-Trace-Id': root } } : { agent }, (res) => {
        if (trace) trace.events.responseHeaders = performance.now();
        stage = 'body';
        res.resume(); // Consume the body so the connection can be reused.
        res.once('end', () => finish(resolve, { status: res.statusCode, destination: destination(), trace }));
        res.once('error', fail);
        res.once('close', () => {
          if (!res.complete) fail(Object.assign(new Error('Response closed early'), { code: 'ECONNRESET' }));
        });
      });
      req.once('socket', (socket) => {
        assignedSocket = socket;
        if (trace) {
          trace.events.socketAssigned = performance.now();
          trace.reusedSocket = Boolean(req.reusedSocket);
        }
        if (req.reusedSocket) reusedSockets++;
        if (req.reusedSocket || !socket.connecting) {
          connectedIP = socket.remoteAddress;
          stage = 'headers';
          return;
        }
        stage = attemptedIP(url.hostname) ? 'connect' : 'dns';
        socket.on('lookup', (error, address) => {
          if (trace) trace.events.lookup = performance.now();
          if (!error) addIP(resolvedIPs, address);
          stage = error ? 'dns' : 'connect';
        });
        socket.on('connectionAttempt', (address) => addIP(attemptedIPs, address));
        socket.on('connectionAttemptFailed', (address, _port, _family, error) => {
          if (settled) return;
          observedTCPAttemptFailures++;
          recordTCPAttemptFailure(address, error?.code);
        });
        socket.on('connectionAttemptTimeout', (address) => {
          if (settled) return;
          observedTCPAttemptFailures++;
          recordTCPAttemptFailure(address, 'ATTEMPT_TIMEOUT');
        });
        socket.once('connect', () => {
          if (trace) trace.events.connected = performance.now();
          socketConnects++;
          connectedIP = socket.remoteAddress;
          stage = url.protocol === 'https:' ? 'tls' : 'headers';
        });
        if (url.protocol === 'https:') socket.once('secureConnect', () => {
          if (trace) trace.events.tlsConnected = performance.now();
          stage = 'headers';
        });
      });
      if (trace) req.once('finish', () => { trace.events.requestFlushed = performance.now(); });
      timeout = setTimeout(() => {
        scriptTimedOut = true;
        req.destroy(Object.assign(new Error('Request timed out'), { code: 'ETIMEDOUT' }));
      }, 10000);
      req.once('error', fail);
    });
  }

  async function attempt() {
    started++;
    inFlight++;
    peakInFlight = Math.max(peakInFlight, inFlight);
    const before = performance.now();
    const root = albTrace ? traceRoot(started) : null;
    const phase = rampUp > 0 && before < rampEnd ? 'ramp' : 'hold';
    try {
      const { status, destination, trace } = await get(root, before);
      countByKey(statuses, status);
      if (status >= 200 && status < 300) succeeded++;
      if (status >= 200 && status < 300) {
        countByKey(successDestinations, destination);
        countByKey(windowSuccessDestinations, destination);
        const latency = performance.now() - before;
        successLatency.add(latency);
        phaseSuccessLatency[phase].add(latency);
        phaseCounts[phase].succeeded++;
      } else {
        countByKey(failureDestinations, destination);
        countByKey(windowFailureDestinations, destination);
        const detail = `HTTP_${status}@response`;
        countByKey(errorDetails, detail);
        countByKey(windowErrorDetails, detail);
        recordTraceFailure(trace, detail, destination, 'response');
      }
    } catch (error) {
      const code = error.code || 'UNKNOWN';
      const detail = `${code}@${error.stage || 'unknown'}${error.timeoutSource ? `(${error.timeoutSource})` : ''}`;
      countByKey(errors, code);
      countByKey(errorDetails, detail);
      countByKey(windowErrorDetails, detail);
      const destination = error.destination || 'unresolved';
      countByKey(failureDestinations, destination);
      countByKey(windowFailureDestinations, destination);
      recordTraceFailure(error.trace, detail, destination, error.stage || 'unknown');
      if (failureSamples.length < MAX_FAILURE_SAMPLES && error.stage === 'connect') {
        failureSamples.push({ time: new Date().toISOString(), failure: detail, destination });
      }
    }
    allLatency.add(performance.now() - before);
    phaseCounts[phase].completed++;
    completed++;
    inFlight--;
  }

  async function worker() {
    while (!stopping && started < total) await attempt();
  }

  async function durationWorker() {
    while (!stopping && performance.now() < deadline) await attempt();
  }

  async function runRamped() {
    const workers = [];
    const spacing = rampUp * 1000 / Math.max(concurrency - 1, 1);
    const minimumSpacing = Math.max(1, spacing * 0.75);
    let previousLaunchAt = begin - minimumSpacing;
    for (let index = 0; index < concurrency && !stopping; index++) {
      // Limit catch-up after client lag without accumulating ordinary timer jitter.
      const scheduled = Math.max(begin + index * spacing, previousLaunchAt + minimumSpacing);
      while (!stopping && performance.now() < scheduled) {
        await sleep(Math.min(100, Math.ceil(scheduled - performance.now())));
      }
      if (stopping || performance.now() >= deadline) break;
      workersStarted++;
      workers.push(durationWorker());
      previousLaunchAt = performance.now();
      if (workersStarted === concurrency) rampReachedAt = previousLaunchAt;
    }
    await Promise.all(workers);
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
    : optionMode
      ? `maximum throughput for ${duration}s${rampUp > 0 ? ` (${rampUp}s ramp, ${duration - rampUp}s hold)` : ''}`
      : `${total} requests`;
  console.log(`GET ${url.href} | ${workload} | concurrency ${concurrency} | timeout 10s`);
  let lastCompleted = 0;
  let lastSucceeded = 0;
  let lastSocketConnects = 0;
  let lastReusedSockets = 0;
  let lastTime = begin;
  let highestEventLoopLagP99 = 0;
  let highestEventLoopLagMax = 0;
  const progress = setInterval(() => {
    const now = performance.now();
    const rps = (completed - lastCompleted) / ((now - lastTime) / 1000);
    const count = optionMode ? completed : `${completed}/${total}`;
    const recentSuccesses = succeeded - lastSucceeded;
    const recentFailures = completed - lastCompleted - recentSuccesses;
    const successfulRps = recentSuccesses / ((now - lastTime) / 1000);
    const lagP99 = eventLoopDelay.percentile(99) / 1e6;
    highestEventLoopLagP99 = Math.max(highestEventLoopLagP99, lagP99);
    const lagMax = albTrace ? eventLoopDelay.max / 1e6 : 0;
    if (albTrace) highestEventLoopLagMax = Math.max(highestEventLoopLagMax, lagMax);
    const rampProgress = rampUp > 0 ? ` | workers ${workersStarted}/${concurrency}` : '';
    console.log(`${new Date().toISOString()} | ${count} completed | ${rps.toFixed(1)} req/s | ${completed - succeeded} failed | ${inFlight} in flight${rampProgress} | last 5s: ${recentSuccesses} success (${successfulRps.toFixed(1)} successful req/s), ${recentFailures} failed, failures ${JSON.stringify(countsObject(windowErrorDetails))}, destination IPs 2xx ${JSON.stringify(countsObject(windowSuccessDestinations))} failed ${JSON.stringify(countsObject(windowFailureDestinations))}, TCP attempt failures by IP ${JSON.stringify(countsObject(windowTCPAttemptFailuresByIP))}, TCP connects ${socketConnects - lastSocketConnects}, reused sockets ${reusedSockets - lastReusedSockets}, client event-loop lag p99 ${lagP99.toFixed(1)}ms${albTrace ? `, max ${lagMax.toFixed(1)}ms` : ''}`);
    lastCompleted = completed;
    lastSucceeded = succeeded;
    lastSocketConnects = socketConnects;
    lastReusedSockets = reusedSockets;
    lastTime = now;
    windowErrorDetails.clear();
    windowSuccessDestinations.clear();
    windowFailureDestinations.clear();
    windowTCPAttemptFailuresByIP.clear();
    eventLoopDelay.reset();
  }, 5000);

  try {
    if (rate !== undefined) {
      await runPaced();
    } else if (optionMode) {
      if (rampUp > 0) {
        await runRamped();
      } else {
        workersStarted = concurrency;
        await Promise.all(Array.from({ length: concurrency }, durationWorker));
      }
    } else {
      await Promise.all(Array.from({ length: concurrency }, worker));
    }
  } finally {
    clearInterval(progress);
    if (albTrace) highestEventLoopLagMax = Math.max(highestEventLoopLagMax, eventLoopDelay.max / 1e6);
    eventLoopDelay.disable();
    agent.destroy();
    process.removeListener('SIGINT', stop);
  }

  const seconds = (performance.now() - begin) / 1000;
  const percentile = (histogram, p) => histogram.percentile(p);
  console.log(`End: ${new Date().toISOString()}`);
  console.log(`Completed: ${completed} | Success (2xx): ${succeeded} | Failed: ${completed - succeeded}`);
  console.log(`Duration: ${seconds.toFixed(2)}s | Average throughput: ${(completed / seconds).toFixed(1)} req/s`);
  if (rate !== undefined) console.log(`Skipped at concurrency limit: ${skipped}`);
  console.log(`Peak client requests in flight: ${peakInFlight}`);
  console.log(`Latency, all attempts: p50=${percentile(allLatency, 0.50)}ms p95=${percentile(allLatency, 0.95)}ms p99=${percentile(allLatency, 0.99)}ms`);
  console.log(`Latency, successful responses: p50=${percentile(successLatency, 0.50)}ms p95=${percentile(successLatency, 0.95)}ms p99=${percentile(successLatency, 0.99)}ms`);
  console.log(`HTTP statuses: ${JSON.stringify(countsObject(statuses))} | Network errors: ${JSON.stringify(countsObject(errors))}`);
  console.log(`Failure details: ${JSON.stringify(countsObject(errorDetails))}`);
  console.log(`Destination IPs, successful responses: ${JSON.stringify(countsObject(successDestinations))}`);
  console.log(`Destination IPs, failed attempts: ${JSON.stringify(countsObject(failureDestinations))}`);
  console.log(`First TCP connection failures: ${JSON.stringify(failureSamples)}`);
  console.log('A comma-separated destination means one request attempted multiple IPs; unresolved means no IP could be identified.');
  console.log(`TCP attempt failures by IP: ${JSON.stringify(countsObject(tcpAttemptFailuresByIP))}`);
  console.log(`First TCP attempt failures by IP: ${JSON.stringify(tcpAttemptFailureSamples)}`);
  console.log('TCP attempt counts include each IP tried, so they can exceed failed request counts; ATTEMPT_TIMEOUT is a Node connection-attempt timeout.');
  console.log(`TCP connections established: ${socketConnects} | Reused sockets assigned: ${reusedSockets} | Highest 5s client event-loop lag p99: ${highestEventLoopLagP99.toFixed(1)}ms${albTrace ? ` | Highest 5s client event-loop lag max: ${highestEventLoopLagMax.toFixed(1)}ms` : ''}`);
  if (albTrace) {
    console.log(`First ALB-traced failures: ${JSON.stringify([...traceFailureSamples.values()].flat())}`);
    console.log(`ALB-traced failure samples omitted: ${traceFailureSamplesOmitted}`);
    console.log('requestFlushed means Node handed the request to the OS; it does not prove the ALB received it.');
  }
  const rampScheduleValid = rampUp === 0 || (rampReachedAt !== undefined && rampReachedAt <= rampEnd + 1000);
  if (rampUp > 0) {
    console.log(`Ramp target: ${workersStarted}/${concurrency} workers started${rampReachedAt ? ` | full concurrency reached after ${((rampReachedAt - begin) / 1000).toFixed(2)}s` : ' | full concurrency not reached'}`);
    if (!rampScheduleValid) {
      console.error('INVALID RAMP: full concurrency was not reached within one second of the scheduled ramp end; do not use the hold results for comparison.');
    }
    for (const phase of ['ramp', 'hold']) {
      const counts = phaseCounts[phase];
      const phaseSeconds = phase === 'ramp' ? rampUp : duration - rampUp;
      const histogram = phaseSuccessLatency[phase];
      console.log(`${phase === 'ramp' ? 'Ramp' : 'Hold'} phase (by request start): ${counts.completed} completed | ${counts.succeeded} success | ${counts.completed - counts.succeeded} failed | ${(counts.succeeded / phaseSeconds).toFixed(1)} successful req/s | success latency p50=${histogram.percentile(0.50)}ms p95=${histogram.percentile(0.95)}ms p99=${histogram.percentile(0.99)}ms`);
    }
  }
  process.exitCode = stopping ? 130 : completed > 0 && completed === succeeded && rampScheduleValid ? 0 : 1;
}

main().catch((error) => {
  console.error(error.message);
  process.exitCode = 1;
});
