/**
 * Saved flows: named, reusable wrave_batch step lists with {{placeholders}}.
 * Stored as JSON on disk so every Wrave process (stdio or server) shares them.
 */

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

export interface FlowStep {
  tool: string;
  args?: Record<string, any>;
  optional?: boolean;
  /** wait_for args proving the step worked; the step is retried if not met. */
  expect?: Record<string, any>;
  retries?: number;
}

export interface SavedFlow {
  name: string;
  description?: string;
  steps: FlowStep[];
  params: string[];
  createdAt: string;
  updatedAt: string;
  runs: number;
  lastRunMs?: number;
}

const PLACEHOLDER = /\{\{\s*([A-Za-z_][A-Za-z0-9_]*)\s*\}\}/g;
const NAME_RE = /^[A-Za-z0-9][A-Za-z0-9 _.-]{0,63}$/;

export function defaultFlowsPath(): string {
  if (process.env.WRAVE_FLOWS_FILE) return process.env.WRAVE_FLOWS_FILE;
  const base = process.platform === 'win32'
    ? path.join(process.env.LOCALAPPDATA || path.join(os.homedir(), 'AppData', 'Local'), 'Wrave')
    : path.join(os.homedir(), '.wrave');
  return path.join(base, 'flows.json');
}

/** Every {{name}} placeholder used anywhere in the steps, in first-seen order. */
export function extractParams(value: any, found: string[] = []): string[] {
  if (typeof value === 'string') {
    for (const m of value.matchAll(PLACEHOLDER)) if (!found.includes(m[1])) found.push(m[1]);
  } else if (Array.isArray(value)) {
    for (const v of value) extractParams(v, found);
  } else if (value && typeof value === 'object') {
    for (const v of Object.values(value)) extractParams(v, found);
  }
  return found;
}

/** Replaces placeholders. A string that is exactly "{{x}}" takes the param's raw type (boolean/number stay typed). */
export function substitute(value: any, params: Record<string, any>): any {
  if (typeof value === 'string') {
    const whole = value.match(/^\{\{\s*([A-Za-z_][A-Za-z0-9_]*)\s*\}\}$/);
    if (whole) return params[whole[1]];
    return value.replace(PLACEHOLDER, (_m, k) => String(params[k]));
  }
  if (Array.isArray(value)) return value.map((v) => substitute(v, params));
  if (value && typeof value === 'object') {
    const out: Record<string, any> = {};
    for (const [k, v] of Object.entries(value)) out[k] = substitute(v, params);
    return out;
  }
  return value;
}

/** Tab ids are ephemeral, so saved steps never pin one. */
function cleanSteps(steps: any[]): FlowStep[] {
  return steps.map((s) => {
    const tool = String(s?.tool || s?.name || '');
    if (!tool) throw new Error('Every step needs a "tool".');
    const args = { ...(s.args || s.arguments || {}) };
    delete args.tab_id;
    return {
      tool,
      ...(Object.keys(args).length ? { args } : {}),
      ...(s.optional ? { optional: true } : {}),
      ...(s.expect && typeof s.expect === 'object' ? { expect: s.expect } : {}),
      ...(s.retries !== undefined ? { retries: Number(s.retries) } : {}),
    };
  });
}

export class FlowStore {
  constructor(public file: string = defaultFlowsPath()) {}

  private read(): Record<string, SavedFlow> {
    try {
      const data = JSON.parse(fs.readFileSync(this.file, 'utf-8'));
      return data && typeof data === 'object' && data.flows ? data.flows : {};
    } catch {
      return {};
    }
  }

  private write(flows: Record<string, SavedFlow>): void {
    fs.mkdirSync(path.dirname(this.file), { recursive: true });
    const tmp = `${this.file}.${process.pid}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify({ version: 1, flows }, null, 2), 'utf-8');
    fs.renameSync(tmp, this.file);
  }

  private key(name: string): string {
    return String(name || '').trim().toLowerCase();
  }

  list(): SavedFlow[] {
    return Object.values(this.read()).sort((a, b) => a.name.localeCompare(b.name));
  }

  get(name: string): SavedFlow | undefined {
    return this.read()[this.key(name)];
  }

  save(name: string, steps: any[], description?: string): SavedFlow {
    const clean = String(name || '').trim();
    if (!NAME_RE.test(clean)) throw new Error('Flow name must be 1-64 chars: letters, digits, space, _ . -');
    if (!Array.isArray(steps) || steps.length === 0) throw new Error('A flow needs at least one step.');
    if (steps.length > 50) throw new Error('A flow can contain at most 50 steps.');
    const cleaned = cleanSteps(steps);
    if (cleaned.some((s) => s.tool === 'wrave_batch' || s.tool === 'wrave_run_flow' || s.tool === 'batch' || s.tool === 'run_flow')) {
      throw new Error('Flows cannot contain wrave_batch or wrave_run_flow steps.');
    }
    const flows = this.read();
    const prev = flows[this.key(clean)];
    const now = new Date().toISOString();
    const flow: SavedFlow = {
      name: clean,
      description: description ?? prev?.description,
      steps: cleaned,
      params: extractParams(cleaned),
      createdAt: prev?.createdAt || now,
      updatedAt: now,
      runs: prev?.runs || 0,
      lastRunMs: prev?.lastRunMs,
    };
    flows[this.key(clean)] = flow;
    this.write(flows);
    return flow;
  }

  recordRun(name: string, ms: number): void {
    const flows = this.read();
    const f = flows[this.key(name)];
    if (!f) return;
    f.runs = (f.runs || 0) + 1;
    f.lastRunMs = ms;
    try { this.write(flows); } catch {}
  }

  delete(name: string): boolean {
    const flows = this.read();
    if (!flows[this.key(name)]) return false;
    delete flows[this.key(name)];
    this.write(flows);
    return true;
  }
}
