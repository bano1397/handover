import { describe, expect, it } from 'vitest';
import fc from 'fast-check';
import { Item, ItemType, Role } from '../src/domain/types';
import { evaluateRisks } from '../src/engine/risks';
import { median, rankAreas, scoreArea } from '../src/engine/successors';
import { AreaSignals } from '../src/collectors/signals';
import { confluencePageIdFromUrl } from '../src/collectors/signals';

const ME = 'me';
const mk = (p: Partial<Item> & { ref: string; type: ItemType }): Item => ({
  id: p.ref.split(':')[1],
  title: p.ref,
  url: `https://s/${p.ref}`,
  roles: [],
  open: true,
  area: 'OPS',
  facts: {},
  fetchedAt: 't',
  ...p,
});

describe('risk rules', () => {
  it('R1 fires only when the subject wrote every recent version and an open issue links to the page', () => {
    const page = mk({ ref: 'page:10', type: 'page', area: 'DOC', roles: ['page-owner'], facts: { recentEditorIds: [ME, ME], lastEditorId: ME } });
    const issue = mk({ ref: 'issue:OPS-1', type: 'issue', roles: ['assignee'], facts: { confluencePageIds: ['10'] } });
    expect(evaluateRisks([page, issue], { subjectAccountId: ME }).risks.filter((r) => r.rule === 'R1').map((r) => r.itemRefs)).toEqual([['page:10', 'issue:OPS-1']]);
    const shared = { ...page, facts: { ...page.facts, recentEditorIds: [ME, 'other'] } };
    expect(evaluateRisks([shared, issue], { subjectAccountId: ME }).risks.some((r) => r.rule === 'R1')).toBe(false);
    expect(evaluateRisks([page], { subjectAccountId: ME }).risks.some((r) => r.rule === 'R1')).toBe(false);
  });

  it('R2 needs high priority, detail read, and nobody else involved', () => {
    const base = { type: 'issue' as const, roles: ['assignee'] as Role[], priority: 'High' };
    const alone = mk({ ref: 'issue:OPS-2', ...base, facts: { detailRead: true, otherPeople: [] } });
    const helped = mk({ ref: 'issue:OPS-3', ...base, facts: { detailRead: true, otherPeople: ['x'] } });
    const unread = mk({ ref: 'issue:OPS-4', ...base, facts: {} });
    const low = mk({ ref: 'issue:OPS-5', ...base, priority: 'Low', facts: { detailRead: true, otherPeople: [] } });
    const r2 = evaluateRisks([alone, helped, unread, low], { subjectAccountId: ME }).risks.filter((r) => r.rule === 'R2');
    expect(r2.map((r) => r.itemRefs[0])).toEqual(['issue:OPS-2']);
  });

  it('R3, R4, R5, R6 and the R4 successor-chosen exception', () => {
    const items = [
      mk({ ref: 'approval:SD-1:5', type: 'approval', roles: ['approver'] }),
      mk({ ref: 'project:OPS', type: 'project', roles: ['project-lead'] }),
      mk({ ref: 'dashboard:7', type: 'dashboard', roles: ['dashboard-owner'] }),
      mk({ ref: 'issue:OPS-9', type: 'issue', roles: ['assignee'], facts: { isEpic: true, linksRead: true, confluencePageIds: [] } }),
    ];
    const rules = evaluateRisks(items, { subjectAccountId: ME }).risks.map((r) => r.rule).sort();
    expect(rules).toEqual(['R3', 'R4', 'R5', 'R6']);
    expect(evaluateRisks(items, { subjectAccountId: ME, successorChosenAreas: ['OPS'] }).risks.some((r) => r.rule === 'R4')).toBe(false);
  });

  it('R7 is reported as not checked when there is no watcher data', () => {
    const { rules } = evaluateRisks([mk({ ref: 'page:1', type: 'page' })], { subjectAccountId: ME });
    expect(rules.find((r) => r.rule === 'R7')!.evaluated).toBe(false);
  });

  it('never cites an item that is not in the input, and sorts by severity (property)', () => {
    const roles: Role[] = ['assignee', 'approver', 'project-lead', 'dashboard-owner', 'page-owner'];
    const types: ItemType[] = ['issue', 'approval', 'project', 'dashboard', 'page'];
    const arbItem = fc.record({
      n: fc.integer({ min: 0, max: 30 }),
      t: fc.integer({ min: 0, max: 4 }),
      open: fc.boolean(),
      pri: fc.constantFrom('High', 'Low', undefined),
      editors: fc.array(fc.constantFrom(ME, 'a', 'b'), { maxLength: 4 }),
      links: fc.array(fc.integer({ min: 0, max: 40 }).map(String), { maxLength: 3 }),
      others: fc.array(fc.constantFrom('a', 'b'), { maxLength: 2 }),
    });
    fc.assert(
      fc.property(fc.array(arbItem, { maxLength: 40 }), (raw) => {
        const items = raw.map((r) =>
          mk({
            ref: `${types[r.t]}:${r.n}`,
            type: types[r.t],
            roles: [roles[r.t]],
            open: r.open,
            priority: r.pri,
            facts: { recentEditorIds: r.editors, confluencePageIds: r.links, otherPeople: r.others, detailRead: true, linksRead: true, isEpic: r.n % 2 === 0 },
          }),
        );
        const known = new Set(items.map((i) => i.ref));
        const { risks } = evaluateRisks(items, { subjectAccountId: ME });
        const order = { high: 0, medium: 1, low: 2 };
        for (let i = 0; i < risks.length; i++) {
          expect(risks[i].itemRefs.length).toBeGreaterThan(0);
          for (const ref of risks[i].itemRefs) expect(known.has(ref)).toBe(true);
          if (i > 0) expect(order[risks[i - 1].severity]).toBeLessThanOrEqual(order[risks[i].severity]);
        }
      }),
    );
  });
});

describe('successor scoring', () => {
  const area = (people: AreaSignals['people']): AreaSignals => ({ area: 'OPS', kind: 'project', people });
  const p = (id: string, o: Partial<AreaSignals['people'][string]> = {}) => ({
    accountId: id, name: id.toUpperCase(), recentRefs: [], openAssigned: 1, leadsComponent: false, eligible: true, ...o,
  });

  it('applies the fixed formula and explains every point', () => {
    const items = [
      mk({ ref: 'issue:OPS-1', type: 'issue', roles: ['watcher'], facts: { assigneeId: 'a' } }),
      mk({ ref: 'issue:OPS-2', type: 'issue', roles: ['assignee'], facts: { otherPeople: ['a'] } }),
    ];
    const a = area({ a: p('a', { recentRefs: ['issue:OPS-7'], leadsComponent: true }), b: p('b', { recentRefs: ['issue:OPS-8'] }) });
    const [first, second] = scoreArea({ subjectAccountId: ME, items, areas: [a], teams: { me: ['t1'], a: ['t1'], b: [] } }, a);
    // a: 3*2 shared + 2*1 recent + 2 team + 1 fit = 11
    expect(first.accountId).toBe('a');
    expect(first.score).toBe(11);
    expect(first.breakdown.reduce((s, b) => s + b.points, 0)).toBe(first.score);
    expect(first.breakdown[0].itemRefs.sort()).toEqual(['issue:OPS-1', 'issue:OPS-2']);
    expect(second.score).toBe(2);
  });

  it('penalises overload, excludes the subject and ineligible people, caps recent at 5', () => {
    const recent = Array.from({ length: 9 }, (_, i) => `issue:OPS-${i}`);
    const a = area({
      [ME]: p(ME, { recentRefs: recent }),
      busy: p('busy', { recentRefs: recent, openAssigned: 50 }),
      calm: p('calm', { recentRefs: recent, openAssigned: 2 }),
      gone: p('gone', { recentRefs: recent, eligible: false }),
      x: p('x', { openAssigned: 2 }),
    });
    const out = scoreArea({ subjectAccountId: ME, items: [], areas: [a], teams: null }, a);
    expect(out.map((c) => c.accountId)).toEqual(['calm', 'busy']);
    expect(out[0].score).toBe(10);
    expect(out[1].score).toBe(7);
  });

  it('total always equals the breakdown, at most 3 results, ties go to lower load (property)', () => {
    const arbPerson = fc.record({
      recent: fc.integer({ min: 0, max: 8 }),
      load: fc.integer({ min: 0, max: 30 }),
      lead: fc.boolean(),
      eligible: fc.boolean(),
    });
    fc.assert(
      fc.property(fc.array(arbPerson, { maxLength: 12 }), (people) => {
        const map: AreaSignals['people'] = {};
        people.forEach((x, i) => (map[`u${i}`] = p(`u${i}`, { recentRefs: Array.from({ length: x.recent }, (_, k) => `issue:OPS-${k}`), openAssigned: x.load, leadsComponent: x.lead, eligible: x.eligible })));
        const a = area(map);
        const out = scoreArea({ subjectAccountId: ME, items: [], areas: [a], teams: null }, a);
        expect(out.length).toBeLessThanOrEqual(3);
        for (let i = 0; i < out.length; i++) {
          expect(out[i].breakdown.reduce((s, b) => s + b.points, 0)).toBe(out[i].score);
          expect(map[out[i].accountId].eligible).toBe(true);
          if (i > 0) {
            expect(out[i - 1].score).toBeGreaterThanOrEqual(out[i].score);
            if (out[i - 1].score === out[i].score) expect(out[i - 1].openAssigned).toBeLessThanOrEqual(out[i].openAssigned);
          }
        }
      }),
    );
  });

  it('helpers', () => {
    expect(median([5, 1, 3])).toBe(3);
    expect(median([1, 2, 3, 4])).toBe(2.5);
    expect(rankAreas([mk({ ref: 'issue:A-1', type: 'issue', area: 'A' }), mk({ ref: 'issue:B-1', type: 'issue', area: 'B' }), mk({ ref: 'issue:B-2', type: 'issue', area: 'B' })])).toEqual(['B', 'A']);
    expect(confluencePageIdFromUrl('https://x.atlassian.net/wiki/spaces/DOC/pages/12345/Title')).toBe('12345');
    expect(confluencePageIdFromUrl('https://x.atlassian.net/wiki/pages/viewpage.action?pageId=987')).toBe('987');
    expect(confluencePageIdFromUrl('https://example.com/a')).toBeUndefined();
  });
});

describe('successor guards from the first real run', () => {
  const mkA = (people: AreaSignals['people']): AreaSignals => ({ area: 'OPS', kind: 'project', people });
  it('ignores reporter-only links, caps shared items, and excludes automation accounts', () => {
    const items = Array.from({ length: 40 }, (_, i) =>
      mk({ ref: `issue:OPS-${i}`, type: 'issue', roles: ['assignee'], facts: { reporterId: 'bot1', otherPeople: ['dev'] } }),
    );
    const base = { recentRefs: [], openAssigned: 1, leadsComponent: false, eligible: true };
    const a = mkA({ bot1: { accountId: 'bot1', name: 'field-demo-bot', ...base }, dev: { accountId: 'dev', name: 'Dev Person', ...base } });
    const out = scoreArea({ subjectAccountId: ME, items, areas: [a], teams: null }, a);
    expect(out.map((c) => c.accountId)).toEqual(['dev']);
    expect(out[0].score).toBe(30);
  });
});

describe('teamDetail', () => {
  it('names shared teams from Teamwork Graph when known', async () => {
    const { teamDetail } = await import('../src/engine/successors');
    expect(teamDetail([], {})).toBe('none in Teamwork Graph');
    expect(teamDetail(['t1'], {})).toBe('1 shared team(s), from Teamwork Graph');
    expect(teamDetail(['t1', 't2', 't3'], { t1: 'Platform', t2: 'Design', t3: 'Ops' })).toBe('Platform, Design and 1 more, from Teamwork Graph');
  });
});

describe('risk explanations', () => {
  it('every rule has a plain "why it matters" line', async () => {
    const { RULES } = await import('../src/engine/risks');
    for (const r of Object.values(RULES)) expect(r.why.length).toBeGreaterThan(20);
  });
});

describe('checklist CSV', () => {
  it('escapes commas and quotes, one row per change', async () => {
    const { checklistCsv } = await import('../ui/src/checklist');
    const csv = checklistCsv([
      { itemRef: 'issue:OPS-1', title: 'Fix "login", fast', url: 'https://s/OPS-1', kind: 'reassign', to: { name: 'Bob' }, status: 'proposed' },
      { itemRef: 'page:9', title: 'Runbook', url: 'https://s/p/9', kind: 'manual', task: 'Change the page owner', status: 'manual' },
    ]);
    const lines = csv.split('\n');
    expect(lines).toHaveLength(3);
    expect(lines[1]).toBe('OPS-1,"Fix ""login"", fast",Reassign issue,Bob,proposed,,https://s/OPS-1');
    expect(lines[2]).toBe('9,Runbook,Change the page owner,,manual,,https://s/p/9');
  });
});

import { fitMirror, isConfluenceContext } from '../src/actions/mcpMirror';
describe('MCP mirror', () => {
  it('detects the Confluence installation', () => {
    expect(isConfluenceContext({ installContext: 'ari:cloud:confluence::site/abc' })).toBe(true);
    expect(isConfluenceContext({ installContext: 'ari:cloud:jira::site/abc' })).toBe(false);
    expect(isConfluenceContext(undefined)).toBe(false);
  });
  it('shrinks a large copy under the limit and says so', () => {
    const ev = Array.from({ length: 20 }, (_, i) => ({ ref: `R-${i}`, title: 'x'.repeat(80), url: 'https://example.test/' + i }));
    const entry = {
      status: { status: 'ready' },
      gaps: { risks: Array.from({ length: 40 }, () => ({ rule: 'R1', why: 'y'.repeat(100), evidence: ev })) },
      successors: { areas: Array.from({ length: 30 }, () => ({ area: 'A', candidates: Array.from({ length: 5 }, () => ({ name: 'n', breakdown: [{ label: 'l', evidence: ev }] })) })) },
      plan: { changes: {} },
      savedAt: 'now',
    };
    const out = fitMirror(entry as any, 30000);
    expect(JSON.stringify(out).length).toBeLessThanOrEqual(30000);
    expect(out.gaps.copyNote).toMatch(/Shortened/);
    expect(out.status).toEqual({ status: 'ready' });
  });
  it('leaves a small copy unchanged', () => {
    const entry = { status: {}, gaps: { risks: [] }, successors: { areas: [] }, plan: {}, savedAt: 'now' };
    expect(fitMirror(entry as any)).toEqual(entry);
  });
});
