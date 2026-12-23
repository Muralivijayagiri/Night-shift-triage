import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const RUNS_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', 'runs');
const LOG_FILE = path.join(RUNS_DIR, 'night-shift.log');

export function log(tag, message) {
  fs.mkdirSync(RUNS_DIR, { recursive: true });
  const line = `[${new Date().toISOString()}] [${tag}] ${message}`;
  fs.appendFileSync(LOG_FILE, `${line}\n`, 'utf8');
  console.log(line);
}
