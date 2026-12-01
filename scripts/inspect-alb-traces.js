'use strict';

// Correlate sampled --alb-trace client failures with downloaded ALB access logs.
// This reads local files only. ALB log delivery is delayed and best effort.
const { createReadStream } = require('node:fs');
const { opendir, readFile } = require('node:fs/promises');
const path = require('node:path');
const { pipeline } = require('node:stream/promises');
const { createGunzip } = require('node:zlib');

const USAGE = 'Usage: node scripts/inspect-alb-traces.js <worker.log> <downloaded-alb-logs-directory>';
const SAMPLE_PREFIX = 'First ALB-traced failures: ';
const ROOT_RE = /Root=1-[0-9a-f]{8}-[0-9a-f]{24}\b/i;

function rootFrom(value) {
  if (typeof value !== 'string') return undefined;
  const match = value.match(ROOT_RE);
  return match ? `Root=${match[0].slice(5).toLowerCase()}` : undefined;
}

function parseSamples(workerLog) {
  const lines = workerLog.split(/\r?\n/).filter((line) => line.startsWith(SAMPLE_PREFIX));
  if (lines.length === 0) {
    throw new Error('The worker log has no "First ALB-traced failures" line. Run load-test.js with --alb-trace.');
  }
  const samples = [];
  const seen = new Set();
  for (const line of lines) {
    let parsed;
    try {
      parsed = JSON.parse(line.slice(SAMPLE_PREFIX.length));
    } catch (error) {
      throw new Error(`Invalid ALB-traced failures JSON: ${error.message}`);
    }
    if (!Array.isArray(parsed)) throw new Error('ALB-traced failures must be a JSON array.');
    for (const sample of parsed) {
      const root = rootFrom(sample?.root);
      if (!root) throw new Error('An ALB-traced failure sample has no valid Root ID.');
      if (!seen.has(root)) {
        samples.push({ ...sample, root });
        seen.add(root);
      }
    }
  }
  return samples;
}

// ALB fields are space-delimited, except fields wrapped in double quotes.
// Backslash-escaped characters inside quotes must not close the field.
function splitAlbFields(line) {
  const fields = [];
  let i = 0;
  while (i < line.length) {
    while (i < line.length && /\s/.test(line[i])) i++;
    if (i === line.length) break;
    if (line[i] === '"') {
      const start = ++i;
      while (i < line.length) {
        if (line[i] === '\\' && i + 1 < line.length) {
          i += 2;
        } else if (line[i] === '"') {
          break;
        } else {
          i++;
        }
      }
      fields.push(line.slice(start, i));
      if (line[i] === '"') i++;
    } else {
      const start = i;
      while (i < line.length && !/\s/.test(line[i])) i++;
      fields.push(line.slice(start, i));
    }
  }
  return fields;
}

function parseAccessLine(line, sampledRoots) {
  const possibleRoot = rootFrom(line);
  if (!possibleRoot || !sampledRoots.has(possibleRoot)) return null;

  const fields = splitAlbFields(line);
  // AWS appends new fields to the end of access log records; the fields used
  // here occupy fixed positions 2, 5-10, 18, and 22 in the documented format.
  if (fields.length < 22) return null;
  const root = rootFrom(fields[17]);
  if (!root || !sampledRoots.has(root)) return null;
  return {
    root,
    requestCreated: fields[21],
    responseTime: fields[1],
    target: fields[4],
    elbStatus: fields[8],
    targetStatus: fields[9],
    requestProcessing: fields[5],
    targetProcessing: fields[6],
    responseProcessing: fields[7],
  };
}

async function* accessLogFiles(directory) {
  const entries = [];
  for await (const entry of await opendir(directory)) entries.push(entry);
  entries.sort((a, b) => a.name.localeCompare(b.name));
  for (const entry of entries) {
    const fullPath = path.join(directory, entry.name);
    if (entry.isDirectory()) {
      yield* accessLogFiles(fullPath);
    } else if (entry.isFile() && entry.name.endsWith('.log.gz') &&
      !entry.name.startsWith('health_check_log_') && !entry.name.startsWith('conn_log_')) {
      yield fullPath;
    }
  }
}

async function scanFile(filename, sampledRoots, matches) {
  let pending = '';
  const decoder = new TextDecoder();
  function consumeLine(line) {
    const record = parseAccessLine(line, sampledRoots);
    if (record) matches.get(record.root).push(record);
  }
  try {
    await pipeline(createReadStream(filename), createGunzip(), async (source) => {
      for await (const chunk of source) {
        pending += decoder.decode(chunk, { stream: true });
        let start = 0;
        let newline = pending.indexOf('\n');
        while (newline !== -1) {
          consumeLine(pending.slice(start, newline).replace(/\r$/, ''));
          start = newline + 1;
          newline = pending.indexOf('\n', start);
        }
        pending = pending.slice(start);
      }
      pending += decoder.decode();
      if (pending) consumeLine(pending);
    });
  } catch (error) {
    throw new Error(`Failed to read ALB log ${filename}: ${error.message}`, { cause: error });
  }
}

function display(value) {
  return value === undefined || value === null ? '-' : String(value);
}

function printReport(samples, matches, filesScanned) {
  let matched = 0;
  console.log(`ALB-traced client failure samples: ${samples.length}`);
  console.log(`ALB access-log files scanned: ${filesScanned}`);
  for (const [index, sample] of samples.entries()) {
    const records = matches.get(sample.root);
    if (records.length) matched++;
    console.log(`\n[${index + 1}/${samples.length}] ${sample.root}`);
    console.log(`  Client: ${display(sample.time)} | ${display(sample.failure)} | destination ${display(sample.destination)} | reused socket ${display(sample.reusedSocket)}`);
    if (sample.elapsedMs && typeof sample.elapsedMs === 'object') {
      console.log(`  Client elapsed ms: ${JSON.stringify(sample.elapsedMs)}`);
    }
    if (!records.length) {
      console.log('  ALB: no matching access-log record');
      continue;
    }
    for (const record of records) {
      console.log(`  ALB: request created ${record.requestCreated} | response time ${record.responseTime} | target ${record.target}`);
      console.log(`       ELB status ${record.elbStatus} | target status ${record.targetStatus} | request/target/response processing ${record.requestProcessing}/${record.targetProcessing}/${record.responseProcessing} s`);
    }
  }
  console.log(`\nMatched samples: ${matched} | Unmatched samples: ${samples.length - matched}`);
  console.log('ALB access logs are delivered later and on a best-effort basis. An unmatched sample does not prove the request never reached the ALB.');
}

async function main(args) {
  if (args.length === 1 && args[0] === '--help') {
    console.log(USAGE);
    return;
  }
  if (args.length !== 2) throw new Error(USAGE);
  const [workerLogPath, directory] = args;
  const samples = parseSamples(await readFile(workerLogPath, 'utf8'));
  const sampledRoots = new Set(samples.map((sample) => sample.root));
  const matches = new Map(samples.map((sample) => [sample.root, []]));
  let filesScanned = 0;
  if (samples.length) {
    for await (const filename of accessLogFiles(directory)) {
      await scanFile(filename, sampledRoots, matches);
      filesScanned++;
    }
    if (filesScanned === 0) throw new Error(`No ALB access .log.gz files found under ${directory}.`);
  }
  printReport(samples, matches, filesScanned);
}

if (require.main === module) {
  main(process.argv.slice(2)).catch((error) => {
    console.error(error.message);
    process.exitCode = 1;
  });
}

module.exports = { parseSamples, parseAccessLine, splitAlbFields };
