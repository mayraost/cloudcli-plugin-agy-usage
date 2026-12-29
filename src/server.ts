import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { LiveCache, parseAgyUsage } from './live.js';
import { aggregate } from './history.js';
import { loadAgySessions } from './transcripts.js';

const execFileAsync = promisify(execFile);

const AGY_DIR = process.env.AGY_CONFIG_DIR || path.join(os.homedir(), '.gemini', 'antigravity-cli');

function isExecutable(filePath: string): boolean {
  try {
    fs.accessSync(filePath, fs.constants.X_OK);
    return true;
  } catch {
    return false;
  }
}

function resolveAgyBinary(): string {
  const override = process.env.AGY_BIN;
  if (override && isExecutable(override)) return override;

  const pathDirs = (process.env.PATH ?? '').split(path.delimiter).filter(Boolean);
  for (const dir of pathDirs) {
    const candidate = path.join(dir, 'agy');
    if (isExecutable(candidate)) return candidate;
  }

  const serviceBin = path.join(os.homedir(), '.nvm', 'service', 'bin', 'agy');
  if (isExecutable(serviceBin)) return serviceBin;

  throw Object.assign(new Error('Antigravity CLI (agy) binary not found in PATH.'), { status: 404 });
}

async function fetchAgyUsage() {
  const bin = resolveAgyBinary();
  let stdout: string;
  try {
    ({ stdout } = await execFileAsync(bin, ['usage', '--json'], {
      timeout: 15_000,
      maxBuffer: 1024 * 1024,
    }));
  } catch (err: any) {
    const detail = typeof err?.stderr === 'string' && err.stderr.trim() ? `: ${err.stderr.trim()}` : '';
    throw Object.assign(new Error(`agy usage failed${detail}`), { status: 502 });
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(stdout);
  } catch {
    throw Object.assign(new Error('Invalid JSON returned by agy usage --json.'), { status: 502 });
  }
  return parseAgyUsage(parsed);
}

const liveCache = new LiveCache(fetchAgyUsage);

async function getHistory(days: number) {
  return aggregate(await loadAgySessions(AGY_DIR), days, Date.now());
}

const server = http.createServer(async (req, res) => {
  res.setHeader('Content-Type', 'application/json');
  try {
    const url = new URL(req.url ?? '/', 'http://localhost');
    if (req.method === 'GET' && url.pathname === '/live') {
      const force = url.searchParams.get('refresh') === '1';
      res.end(JSON.stringify(await liveCache.get(force)));
      return;
    }
    if (req.method === 'GET' && url.pathname === '/history') {
      const days = Math.min(Math.max(Number(url.searchParams.get('days')) || 30, 1), 365);
      res.end(JSON.stringify(await getHistory(days)));
      return;
    }
    res.writeHead(404);
    res.end(JSON.stringify({ error: 'Not found' }));
  } catch (err: any) {
    res.writeHead(typeof err?.status === 'number' ? err.status : 500);
    res.end(JSON.stringify({ error: err?.message ?? 'Internal error' }));
  }
});

server.listen(0, '127.0.0.1', () => {
  const addr = server.address();
  if (addr && typeof addr !== 'string') {
    console.log(JSON.stringify({ ready: true, port: addr.port }));
  }
});
