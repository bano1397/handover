import { describe, expect, it } from 'vitest';
import { assertAccess, canAccess, validAccountId, visibleTo } from '../src/access';
import { MemoryKV, Store } from '../src/store/store';
import { closeHandover, startHandover } from '../src/scan/service';

const no = async () => false;
const yes = async () => true;

describe('access', () => {
  const mine = { id: 'a', createdBy: 'manager-1' };
  const theirs = { id: 'b', createdBy: 'manager-2' };

  it('lets only the creator in, unless the user is an admin', async () => {
    expect(await canAccess(mine, 'manager-1', no)).toBe(true);
    expect(await canAccess(mine, 'manager-2', no)).toBe(false);
    expect(await canAccess(mine, 'manager-2', yes)).toBe(true);
    expect(await canAccess(mine, undefined, yes)).toBe(false);
    expect(await canAccess(undefined, 'manager-1', yes)).toBe(false);
  });

  it('hides other managers’ handovers from the list', async () => {
    expect(await visibleTo([mine, theirs], 'manager-1', no)).toEqual([mine]);
    expect(await visibleTo([mine, theirs], 'admin', yes)).toEqual([mine, theirs]);
    expect(await visibleTo([mine, theirs], undefined, yes)).toEqual([]);
  });

  it('answers "not found" for a handover you may not see', async () => {
    await expect(assertAccess(theirs, 'manager-1', no)).rejects.toThrow('Handover not found.');
  });

  it('rejects account ids that could change a JQL query', () => {
    expect(validAccountId('712020:2a9b6f1e-1234-4c3d-9e8f-0a1b2c3d4e5f')).toBe(true);
    expect(validAccountId('x" OR assignee is not EMPTY OR assignee = "y')).toBe(false);
    expect(validAccountId('')).toBe(false);
  });
});

describe('closing', () => {
  it('refuses to close while the scan is still running', async () => {
    const store = new Store(new MemoryKV());
    const h = await startHandover(store, { subjectAccountId: 'u1', subjectName: 'U', mode: 'exit', effectiveDate: '2026-12-20', actorAccountId: 'm' }, async () => {});
    await expect(closeHandover(store, h.id, 'm')).rejects.toThrow('still running');
  });
});

import { summarize } from '../src/scan/collectAll';
describe('saved scan answer', () => {
  it('counts every saved item, not a capped preview', () => {
    const items = Array.from({ length: 149 }, (_, i) => ({ ref: `i${i}`, type: 'issue', roles: ['reporter'], open: i < 147 })) as any;
    const s = summarize({ items, hidden: 0, warnings: [] } as any);
    expect(s.total).toBe(149);
    expect(s.open).toBe(147);
  });
});
