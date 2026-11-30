import { appendFileSync, mkdirSync } from 'node:fs';
import { join } from 'node:path';

export type Level = 'info' | 'warn' | 'error' | 'critical';

export interface Logger {
  log(level: Level, agent: string, msg: string, data?: Record<string, unknown>): void;
}

export function consoleLogger(sink: (line: string) => void = (l) => process.stdout.write(l + '\n')): Logger {
  return {
    log(level, agent, msg, data) {
      sink(JSON.stringify({ ts: new Date().toISOString(), level, agent, msg, ...data }));
    },
  };
}

export const silentLogger: Logger = { log() {} };

export interface Intervention {
  ts: string;
  action: 'FLATTEN_ALL' | 'CLOSE' | 'REDUCE_HALF' | 'GATE_REJECT' | 'HALT';
  symbol?: string;
  cause: string;
  details?: Record<string, unknown>;
  result?: string;
}

/** Append-only log of every risk-agent intervention (cause + timestamp), to memory, stdout and a JSONL file. */
export class InterventionLog {
  readonly entries: Intervention[] = [];
  private readonly file: string | null;
  private readonly logger: Logger;
  private readonly clock: () => number;

  constructor(dir: string | null, logger: Logger, clock: () => number = Date.now) {
    this.logger = logger;
    this.clock = clock;
    if (dir) {
      mkdirSync(dir, { recursive: true });
      this.file = join(dir, 'interventions.jsonl');
    } else {
      this.file = null;
    }
  }

  record(entry: Omit<Intervention, 'ts'>): Intervention {
    const full: Intervention = { ts: new Date(this.clock()).toISOString(), ...entry };
    this.entries.push(full);
    if (this.file) appendFileSync(this.file, JSON.stringify(full) + '\n');
    const level: Level = entry.action === 'GATE_REJECT' ? 'warn' : 'critical';
    this.logger.log(level, 'risk', `intervention ${entry.action}`, { ...full });
    return full;
  }
}
