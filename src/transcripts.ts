import fs from 'node:fs';
import path from 'node:path';
import readline from 'node:readline';
import { DatabaseSync } from 'node:sqlite';
import { parseAgyTranscriptLine, projectLabelFromUris, SessionEntries, UsageEntry } from './history.js';

const fileCache = new Map<string, { mtimeMs: number; entries: UsageEntry[] }>();

async function readTranscriptFile(file: string, conversationId: string): Promise<UsageEntry[]> {
  const { mtimeMs } = await fs.promises.stat(file);
  const cached = fileCache.get(file);
  if (cached && cached.mtimeMs === mtimeMs) return cached.entries;

  const entries: UsageEntry[] = [];
  const lines = readline.createInterface({ input: fs.createReadStream(file), crlfDelay: Infinity });
  for await (const line of lines) {
    const entry = parseAgyTranscriptLine(line, conversationId);
    if (entry) entries.push(entry);
  }
  fileCache.set(file, { mtimeMs, entries });
  return entries;
}

function loadProjectMap(dbPath: string): Map<string, string> {
  const map = new Map<string, string>();
  let db: DatabaseSync | null = null;
  try {
    if (!fs.existsSync(dbPath)) return map;
    db = new DatabaseSync(dbPath, { readOnly: true });
    const rows = db.prepare('SELECT conversation_id, workspace_uris FROM conversation_summaries').all();
    for (const row of rows) {
      const cid = row.conversation_id;
      const uris = row.workspace_uris;
      if (typeof cid === 'string' && typeof uris === 'string') {
        map.set(cid, projectLabelFromUris(uris));
      }
    }
  } catch {
    /* DB unreadable or schema mismatch — fall back to conversation IDs */
  } finally {
    try {
      db?.close();
    } catch {
      /* ignore close error */
    }
  }
  return map;
}

async function scanBrain(agyDir: string): Promise<SessionEntries[]> {
  const brainDir = path.join(agyDir, 'brain');
  const dbPath = path.join(agyDir, 'conversation_summaries.db');
  const projectMap = loadProjectMap(dbPath);
  const sessions: SessionEntries[] = [];

  let dirs: fs.Dirent[];
  try {
    dirs = await fs.promises.readdir(brainDir, { withFileTypes: true });
  } catch {
    return sessions;
  }

  for (const dir of dirs) {
    if (!dir.isDirectory()) continue;
    const cid = dir.name;
    const transcriptPath = path.join(brainDir, cid, '.system_generated', 'logs', 'transcript.jsonl');
    try {
      const entries = await readTranscriptFile(transcriptPath, cid);
      if (entries.length === 0) continue;
      const project = projectMap.get(cid) ?? cid.slice(0, 8);
      sessions.push({ project, entries });
    } catch {
      /* missing or unreadable transcript — skip */
    }
  }
  return sessions;
}

const inflight = new Map<string, Promise<SessionEntries[]>>();

/** Read all Antigravity sessions under agyDir. Concurrent callers share one scan. */
export function loadAgySessions(agyDir: string): Promise<SessionEntries[]> {
  let scan = inflight.get(agyDir);
  if (!scan) {
    scan = scanBrain(agyDir).finally(() => {
      inflight.delete(agyDir);
    });
    inflight.set(agyDir, scan);
  }
  return scan;
}
