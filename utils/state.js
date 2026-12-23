import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { log } from './logger.js';

const ROOT_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const STATE_PATH = path.join(ROOT_DIR, 'checkpoint.json');
const TMP_PATH = `${STATE_PATH}.tmp`;

function createDefaultState(defaultRepo) {
  return {
    version: '1.0.0',
    targetRepo: defaultRepo,
    startedAt: new Date().toISOString(),
    lastPolledAt: null,
    cyclesCompleted: 0,
    reportIssueNumber: null,
    activeJob: null,
    issues: {},
    crashRecoveries: [],
  };
}

export function loadState(defaultRepo) {
  if (fs.existsSync(STATE_PATH)) {
    return JSON.parse(fs.readFileSync(STATE_PATH, 'utf8'));
  }
  const state = createDefaultState(defaultRepo);
  saveState(state);
  return state;
}

export function saveState(state) {
  const fd = fs.openSync(TMP_PATH, 'w');
  try {
    fs.writeFileSync(fd, `${JSON.stringify(state, null, 2)}\n`, 'utf8');
    fs.fsyncSync(fd);
  } finally {
    fs.closeSync(fd);
  }
  fs.renameSync(TMP_PATH, STATE_PATH);
}

export function sweepOrphanSandboxes() {
  const tmpDir = os.tmpdir();
  const entries = fs.readdirSync(tmpDir, { withFileTypes: true });
  for (const entry of entries) {
    if (!entry.isDirectory() || !entry.name.startsWith('sandbox-')) {
      continue;
    }
    const dir = path.join(tmpDir, entry.name);
    try {
      fs.rmSync(dir, { recursive: true, force: true, maxRetries: 3 });
    } catch (error) {
      const code = error.code ?? 'UNKNOWN';
      if (code === 'EBUSY') {
        log('ERROR', `[CRASH_RECOVERY] Warning: sandbox locked (EBUSY), skipping ${dir}`);
      } else {
        log('ERROR', `[CRASH_RECOVERY] Failed to remove sandbox ${dir}: ${code}`);
      }
    }
  }
}
