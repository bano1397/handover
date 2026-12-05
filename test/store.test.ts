import { describe, expect, it } from 'vitest';
import fc from 'fast-check';
import { MemoryKV, Store, chunkItems } from '../src/store/store';
import { runScan, startHandover, validateStart } from '../src/scan/service';
import { Fetcher } from '../src/collectors/http';
import { Item } from '../src/domain/types';

const item = (n: number, pad = 0): Item => ({
  ref: `issue:A-${n}`, type: 'issue', id: `${n}`, key: `A-${n}`, title: 'x'.repeat(pad), url: `https://s/browse/A-${n}`,
  roles: ['assignee'], open: true, area: 'A', facts: {}, fetchedAt: 't',
});

describe('chunkItems (property)', () => {
  it('keeps every item in order and respects the byte limit', () => {
    fc.assert(
      fc.property(fc.array(fc.integer({ min: 0, max: 3000 }), { maxLength: 60 }), (pads) => {
        const items = pads.map((p, i) => item(i, p));
        const chunks = chunkItems(items, 20_000);
        expect(chunks.flat()).toEqual(items);
        for (const c of chunks) {
          if (c.length > 1) expect(Buffer.byteLength(JSON.stringify(c))).toBeLessThanOrEqual(20_000 + 100);
        }
      }),
    );
  });
});

describe('Store', () => {
  it('round-trips a large snapshot through chunks and replaces old chunks', async () => {
    const kv = new MemoryKV();
    const store = new Store(kv);
    const big = Array.from({ length: 400 }, (_, i) => item(i, 900));
    const chunks = await store.saveSnapshot('h1', big);
    expect(chunks).toBeGreaterThan(1);
    expect(await store.getSnapshot('h1')).toEqual(big);
    await store.saveSnapshot('h1', [item(1)]);
    expect(await store.getSnapshot('h1')).toEqual([item(1)]);
  });

  it('audit log is append-only and ordered by time', async () => {
    let t = 0;
    const store = new Store(new MemoryKV(), () => `2026-12-05T00:00:0${t++}.000Z`);
    await store.audit('h1', 'u', 'created');
    await store.audit('h1', 'u', 'scanned');
    await store.audit('h2', 'u', 'created');
    expect((await store.getAudit('h1')).map((e) => e.event)).toEqual(['created', 'scanned']);
  });
});

describe('validateStart', () => {
  const base = { subjectAccountId: 'a', subjectName: 'A', mode: 'exit' as const, effectiveDate: '2026-12-10', actorAccountId: 'm' };
  it('accepts a valid exit and rejects bad leave dates', () => {
    expect(validateStart(base)).toBeUndefined();
    expect(validateStart({ ...base, mode: 'leave' })).toMatch(/return date/);
    expect(validateStart({ ...base, mode: 'leave', returnDate: '2026-12-01' })).toMatch(/after/);
    expect(validateStart({ ...base, mode: 'leave', returnDate: '2027-01-10' })).toBeUndefined();
    expect(validateStart({ ...base, effectiveDate: 'soon' })).toMatch(/YYYY/);
  });
});

describe('scan lifecycle', () => {
  const ok = (body: any) => ({ status: 200, ok: true, json: async () => body });
  const jira: Fetcher = async (p) => {
    if (p.includes('jql=assignee')) return ok({ issues: [{ id: '1', key: 'OPS-1', fields: { summary: 'Fix', status: { statusCategory: { key: 'new' } }, project: { key: 'OPS' } } }], isLast: true });
    if (p.includes('search/jql')) return ok({ issues: [], isLast: true });
    if (p.includes('project/search')) return ok({ values: [], isLast: true });
    return ok({ values: [] });
  };
  const confluence: Fetcher = async () => ok({ results: [] });

  it('start queues the scan; runScan stores the snapshot and audits', async () => {
    const store = new Store(new MemoryKV());
    const queued: string[] = [];
    const h = await startHandover(store, { subjectAccountId: 's', subjectName: 'Sam', mode: 'exit', effectiveDate: '2026-12-10', actorAccountId: 'm' }, async (id) => {
      queued.push(id);
    });
    expect(queued).toEqual([h.id]);
    expect(h.status).toBe('scanning');
    const done = await runScan(store, h.id, { jira, confluence, siteUrl: 'https://s', actorAccountId: 'm' });
    expect(done.status).toBe('ready');
    expect((await store.getSnapshot(h.id)).map((i) => i.ref)).toEqual(['issue:OPS-1']);
    expect((await store.getAudit(h.id)).map((e) => e.event)).toEqual(['created', 'scanned']);
  });

  it('a failing scan is marked failed and audited, not silently empty', async () => {
    const store = new Store(new MemoryKV());
    const h = await startHandover(store, { subjectAccountId: 's', subjectName: 'Sam', mode: 'exit', effectiveDate: '2026-12-10', actorAccountId: 'm' }, async () => {});
    const broken: Fetcher = async () => ({ status: 401, ok: false, json: async () => ({}) });
    await expect(runScan(store, h.id, { jira: broken, confluence, siteUrl: 'https://s', actorAccountId: 'm' })).rejects.toThrow();
    expect((await store.getHandover(h.id))!.status).toBe('failed');
    expect((await store.getAudit(h.id)).map((e) => e.event)).toContain('scan-failed');
  });
});

describe('rescan and close', () => {
  it('close deletes stored data but keeps the record and audit log', async () => {
    const { closeHandover } = await import('../src/scan/service');
    const store = new Store(new MemoryKV());
    await store.saveHandover({ id: 'h9', subjectAccountId: 's', subjectName: 'S', mode: 'exit', effectiveDate: '2026-12-10', status: 'ready', createdBy: 'm', createdAt: 't' });
    await store.saveSnapshot('h9', [item(1)]);
    await store.saveChoices('h9', { '*': { accountId: 'b', name: 'B' } });
    await closeHandover(store, 'h9', 'm');
    expect(await store.getSnapshot('h9')).toEqual([]);
    expect(await store.getChoices('h9')).toEqual({});
    expect((await store.getHandover('h9'))!.status).toBe('closed');
    expect((await store.getAudit('h9')).map((e) => e.event)).toEqual(['closed']);
  });

  it('rescan refuses a scan that is still running and requeues a stuck one', async () => {
    const { rescan } = await import('../src/scan/service');
    const store = new Store(new MemoryKV());
    const base = { subjectAccountId: 's', subjectName: 'S', mode: 'exit' as const, effectiveDate: '2026-12-10', status: 'scanning' as const, createdBy: 'm', createdAt: 't' };
    await store.saveHandover({ ...base, id: 'fresh', scan: { startedAt: new Date().toISOString() } });
    await store.saveHandover({ ...base, id: 'old', scan: { startedAt: '2026-01-01T00:00:00Z' } });
    const queued: string[] = [];
    await expect(rescan(store, 'fresh', 'm', async (id) => { queued.push(id); })).rejects.toThrow(/still running/);
    await rescan(store, 'old', 'm', async (id) => { queued.push(id); });
    expect(queued).toEqual(['old']);
  });
});
