'use strict';

const fs = require('node:fs');
const path = require('node:path');

const files = process.argv.slice(2);
if (files.length === 0) {
  console.error('Usage: node summarize.js <worker-1.log> [worker-2.log ...]');
  process.exit(2);
}

const totals = { completed: 0, success: 0, failed: 0 };
const failureDetails = new Map();
const tcpFailuresByIP = new Map();
let incomplete = false;

function addCounts(target, source) {
  for (const [key, count] of Object.entries(source)) {
    target.set(key, (target.get(key) || 0) + count);
  }
}

function readCounts(log, label, target) {
  const line = log.split('\n').find((entry) => entry.startsWith(label));
  if (!line) return;
  const raw = line.slice(label.length).split(' | ')[0];
  try {
    addCounts(target, JSON.parse(raw));
  } catch (error) {
    console.error(`Could not parse ${label.trim()}: ${error.message}`);
    incomplete = true;
  }
}

for (const file of files) {
  const log = fs.readFileSync(file, 'utf8');
  const summary = log.match(/^Completed: (\d+) \| Success \(2xx\): (\d+) \| Failed: (\d+)$/m);
  if (!summary) {
    console.error(`${path.basename(file)}: missing final summary; check the worker log`);
    incomplete = true;
    continue;
  }
  const [, completed, success, failed] = summary.map(Number);
  if (completed !== success + failed) {
    console.error(`${path.basename(file)}: inconsistent request counts`);
    incomplete = true;
    continue;
  }
  totals.completed += completed;
  totals.success += success;
  totals.failed += failed;
  console.log(`${path.basename(file)}: ${completed} completed | ${success} success (2xx) | ${failed} failed`);
  readCounts(log, 'Failure details: ', failureDetails);
  readCounts(log, 'TCP attempt failures by IP: ', tcpFailuresByIP);
}

function sortedObject(map) {
  return Object.fromEntries([...map].sort(([left], [right]) => left.localeCompare(right)));
}

console.log(`TOTAL: ${totals.completed} completed | ${totals.success} success (2xx) | ${totals.failed} failed`);
console.log(`Failure details: ${JSON.stringify(sortedObject(failureDetails))}`);
console.log(`TCP attempt failures by IP: ${JSON.stringify(sortedObject(tcpFailuresByIP))}`);
console.log('Check each worker log for latency percentiles and its full request trace.');
if (incomplete) process.exitCode = 1;
