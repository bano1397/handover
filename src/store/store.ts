// Persistence for handovers, inventory snapshots and the audit log.
// Uses Forge KVS through a small interface so tests can use an in-memory map.
import { Item, Mode } from '../domain/types';
import type { Analysis } from '../scan/analyze';
import type { Choices, ProposedChange } from '../engine/plan';

export interface KeyValue {
  get<T>(key: string): Promise<T | undefined>;
  set<T>(key: string, value: T): Promise<void>;
  delete(key: string): Promise<void>;
  /** All values whose key starts with prefix, in key order. */
  list<T>(prefix: string): Promise<Array<{ key: string; value: T }>>;
}

export type HandoverStatus = 'draft' | 'scanning' | 'ready' | 'failed' | 'closed';

export interface Handover {
  id: string;
  subjectAccountId: string;
  subjectName: string;
  mode: Mode;
  effectiveDate: string;
  returnDate?: string;
  status: HandoverStatus;
  createdBy: string;
  createdAt: string;
  planPage?: { id: string; url: string; spaceKey: string; version: number; writtenAt: string };
  scan?: {
    startedAt: string;
    finishedAt?: string;
    step?: string;
    total?: number;
    hidden?: number;
    warnings?: string[];
    risks?: number;
    error?: string;
    steps?: Array<{ step: string; ms: number; items: number }>;
  };
}

export interface AuditEntry {
  ts: string;
  actorAccountId: string;
  handoverId: string;
  event: string;
  details?: Record<string, unknown>;
}

// KVS values are limited to 240 KiB, so snapshots are split into chunks well under that.
export const CHUNK_BYTES = 150_000;

export function chunkItems<T>(items: T[], maxBytes = CHUNK_BYTES): T[][] {
  const chunks: T[][] = [];
  let current: T[] = [];
  let size = 2;
  for (const item of items) {
    const n = Buffer.byteLength(JSON.stringify(item)) + 1;
    if (current.length && size + n > maxBytes) {
      chunks.push(current);
      current = [];
      size = 2;
    }
    current.push(item);
    size += n;
  }
  if (current.length) chunks.push(current);
  return chunks;
}

let auditSeq = 0;
const pad = (n: number) => String(n).padStart(4, '0');

export class Store {
  constructor(private readonly kv: KeyValue, private readonly clock: () => string = () => new Date().toISOString()) {}

  newId(): string {
    return `h${Date.now().toString(36)}${Math.random().toString(36).slice(2, 6)}`;
  }

  getHandover(id: string) {
    return this.kv.get<Handover>(`handover:${id}`);
  }

  async saveHandover(h: Handover) {
    await this.kv.set(`handover:${h.id}`, h);
    return h;
  }

  async listHandovers(): Promise<Handover[]> {
    const rows = await this.kv.list<Handover>('handover:');
    return rows.map((r) => r.value).sort((a, b) => b.createdAt.localeCompare(a.createdAt));
  }

  async updateHandover(id: string, patch: (h: Handover) => Handover): Promise<Handover> {
    const h = await this.getHandover(id);
    if (!h) throw new Error(`Handover ${id} not found`);
    return this.saveHandover(patch(h));
  }

  async saveSnapshot(id: string, items: Item[]) {
    await this.deleteSnapshot(id);
    const chunks = chunkItems(items);
    for (let i = 0; i < chunks.length; i++) await this.kv.set(`snap:${id}:${pad(i)}`, chunks[i]);
    return chunks.length;
  }

  async getSnapshot(id: string): Promise<Item[]> {
    const rows = await this.kv.list<Item[]>(`snap:${id}:`);
    return rows.flatMap((r) => r.value);
  }

  async deleteSnapshot(id: string) {
    for (const r of await this.kv.list(`snap:${id}:`)) await this.kv.delete(r.key);
  }

  /** Risks can be many, so they are chunked like snapshots; the rest fits in one value. */
  async saveAnalysis(id: string, a: Analysis) {
    for (const r of await this.kv.list(`risk:${id}:`)) await this.kv.delete(r.key);
    const chunks = chunkItems(a.risks);
    for (let i = 0; i < chunks.length; i++) await this.kv.set(`risk:${id}:${pad(i)}`, chunks[i]);
    await this.kv.set(`analysis:${id}`, { ...a, risks: [] });
  }

  async getAnalysis(id: string): Promise<Analysis | undefined> {
    const rest = await this.kv.get<Analysis>(`analysis:${id}`);
    if (!rest) return undefined;
    const rows = await this.kv.list<Analysis['risks']>(`risk:${id}:`);
    return { ...rest, risks: rows.flatMap((r) => r.value) };
  }

  async getChoices(id: string): Promise<Choices> {
    return (await this.kv.get<Choices>(`choices:${id}`)) ?? {};
  }

  async saveChoices(id: string, c: Choices) {
    await this.kv.set(`choices:${id}`, c);
  }

  async getChanges(id: string): Promise<ProposedChange[]> {
    const rows = await this.kv.list<ProposedChange[]>(`chg:${id}:`);
    return rows.flatMap((r) => r.value);
  }

  async saveChanges(id: string, changes: ProposedChange[]) {
    const chunks = chunkItems(changes);
    for (let i = 0; i < chunks.length; i++) await this.kv.set(`chg:${id}:${pad(i)}`, chunks[i]);
    for (const r of await this.kv.list(`chg:${id}:`)) {
      if (Number(r.key.split(':').pop()) >= chunks.length) await this.kv.delete(r.key);
    }
  }

  /** Deletes the stored data of a handover (snapshot, analysis, changes, choices). The audit log stays. */
  async purgeData(id: string) {
    await this.deleteSnapshot(id);
    for (const prefix of [`risk:${id}:`, `chg:${id}:`]) for (const r of await this.kv.list(prefix)) await this.kv.delete(r.key);
    await this.kv.delete(`analysis:${id}`);
    await this.kv.delete(`choices:${id}`);
  }

  /** A simple lease so two executions of one handover never run at once. */
  async tryLock(name: string, ttlMs = 15 * 60_000): Promise<boolean> {
    const key = `lock:${name}`;
    const held = await this.kv.get<{ until: number }>(key);
    if (held && held.until > Date.now()) return false;
    await this.kv.set(key, { until: Date.now() + ttlMs });
    return true;
  }

  async unlock(name: string) {
    await this.kv.delete(`lock:${name}`);
  }

  async audit(handoverId: string, actorAccountId: string, event: string, details?: Record<string, unknown>) {
    const ts = this.clock();
    const entry: AuditEntry = { ts, actorAccountId, handoverId, event, details };
    // Key sorts by time, then by a per-process sequence (same-millisecond events stay in order),
    // then a random suffix so two processes never overwrite each other.
    auditSeq = (auditSeq + 1) % 1_000_000;
    await this.kv.set(`audit:${handoverId}:${ts}:${String(auditSeq).padStart(6, '0')}${Math.random().toString(36).slice(2, 6)}`, entry);
    return entry;
  }

  async getAudit(handoverId: string): Promise<AuditEntry[]> {
    return (await this.kv.list<AuditEntry>(`audit:${handoverId}:`)).map((r) => r.value);
  }
}

/** In-memory KeyValue for tests and local runs. */
export class MemoryKV implements KeyValue {
  readonly data = new Map<string, unknown>();
  async get<T>(key: string) {
    return structuredClone(this.data.get(key)) as T | undefined;
  }
  async set<T>(key: string, value: T) {
    this.data.set(key, structuredClone(value));
  }
  async delete(key: string) {
    this.data.delete(key);
  }
  async list<T>(prefix: string) {
    return [...this.data.keys()]
      .filter((k) => k.startsWith(prefix))
      .sort()
      .map((key) => ({ key, value: structuredClone(this.data.get(key)) as T }));
  }
}
