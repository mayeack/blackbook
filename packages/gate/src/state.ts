/**
 * The gate's only state: a random secret and a generation counter, in a 0700 folder outside the repo. The access code
 * is derived from them and the current week, so it rotates by itself (no job to miss) and the `code` command can
 * print it whether or not the gate is running.
 */
import { randomBytes } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

export const DEFAULT_DATA_DIR = path.join(os.homedir(), 'Library', 'Application Support', 'Yeackbot Gate');

export interface GateState {
  /** Derives the access code and signs the session cookies. */
  secret: string;
  /** Bumped by `rotate`: a new code right away, everyone signed out. */
  generation: number;
}

export function dataDirFrom(env: NodeJS.ProcessEnv): string {
  const dir = path.resolve(env.GATE_DATA_DIR?.trim() || DEFAULT_DATA_DIR);
  if (env.VITEST && dir === DEFAULT_DATA_DIR) throw new Error('Tests must set GATE_DATA_DIR to a temporary directory.');
  return dir;
}

/** Creates `file` with `content` unless it exists (whoever gets there first wins: the gate or the `code` command). */
function createOnce(file: string, content: string): void {
  const tmp = `${file}.${process.pid}.tmp`;
  fs.writeFileSync(tmp, content, { mode: 0o600 });
  try {
    fs.linkSync(tmp, file); // atomic, and fails if the file is already there
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code !== 'EEXIST') throw e;
  } finally {
    fs.unlinkSync(tmp);
  }
}

export class StateStore {
  readonly stateFile: string;
  private cached: { key: string; state: GateState } | null = null;

  constructor(dataDir: string) {
    fs.mkdirSync(dataDir, { recursive: true, mode: 0o700 });
    this.stateFile = path.join(dataDir, 'gate.json');
    if (!fs.existsSync(this.stateFile)) createOnce(this.stateFile, this.serialize({ secret: randomBytes(32).toString('base64url'), generation: 0 }));
    this.read();
  }

  /** The current state; a `rotate` from the command line is picked up on the next request. */
  read(): GateState {
    const s = fs.statSync(this.stateFile);
    const key = `${s.ino}:${s.mtimeMs}:${s.size}`;
    if (this.cached?.key === key) return this.cached.state;
    const raw = JSON.parse(fs.readFileSync(this.stateFile, 'utf8')) as Partial<GateState>;
    // Never fall back to a guessable secret: a damaged file stops the gate instead.
    if (typeof raw.secret !== 'string' || raw.secret.length < 32 || !Number.isSafeInteger(raw.generation)) {
      throw new Error(`${this.stateFile} is damaged.`);
    }
    const state = { secret: raw.secret, generation: raw.generation as number };
    this.cached = { key, state };
    return state;
  }

  rotate(): void {
    const { secret, generation } = this.read();
    const tmp = `${this.stateFile}.${process.pid}.tmp`;
    fs.writeFileSync(tmp, this.serialize({ secret, generation: generation + 1 }), { mode: 0o600 });
    fs.renameSync(tmp, this.stateFile);
  }

  private serialize = (s: GateState) => `${JSON.stringify(s)}\n`;
}
