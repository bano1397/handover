import { describe, expect, it } from 'vitest';
import fc from 'fast-check';
import { Fetcher, getJson, HttpError } from '../src/collectors/http';
import { collectIssues, collectLeads, collectFiltersAndDashboards } from '../src/collectors/jira';
import { collectPendingApprovals } from '../src/collectors/jsm';
import { collectPages, enrichPages } from '../src/collectors/confluence';
import { mergeResults } from '../src/domain/types';

const SITE = 'https://example.atlassian.net';
const NOW = () => '2026-12-05T00:00:00.000Z';
const ME = 'acc-me';

type Route = [RegExp, (path: string) => { status?: number; body?: any }];
function fakeFetcher(routes: Route[], log: string[] = []): Fetcher {
  return async (path) => {
    log.push(path);
    for (const [re, fn] of routes) {
      if (re.test(path)) {
        const { status = 200, body = {} } = fn(path);
        return { status, ok: status < 300, json: async () => body, headers: { get: () => null } };
      }
    }
    return { status: 404, ok: false, json: async () => ({}), headers: { get: () => null } };
  };
}

const issue = (key: string, extra: any = {}) => ({
  id: key.replace(/\D/g, ''),
  key,
  fields: {
    summary: `Summary ${key}`,
    status: { name: 'In Progress', statusCategory: { key: 'indeterminate' } },
    priority: { name: 'High' },
    project: { key: key.split('-')[0] },
    issuelinks: [],
    ...extra,
  },
});

describe('getJson', () => {
  it('retries 429 then succeeds', async () => {
    let calls = 0;
    const f: Fetcher = async () => {
      calls++;
      return calls < 3
        ? { status: 429, ok: false, json: async () => ({}), headers: { get: () => null } }
        : { status: 200, ok: true, json: async () => ({ fine: true }) };
    };
    expect(await getJson(f, '/x', { baseDelayMs: 1 })).toEqual({ fine: true });
    expect(calls).toBe(3);
  });

  it('does not retry 403', async () => {
    let calls = 0;
    const f: Fetcher = async () => {
      calls++;
      return { status: 403, ok: false, json: async () => ({}) };
    };
    await expect(getJson(f, '/x', { baseDelayMs: 1 })).rejects.toBeInstanceOf(HttpError);
    expect(calls).toBe(1);
  });
});

describe('collectIssues', () => {
  it('pages with nextPageToken and merges roles for the same issue', async () => {
    const log: string[] = [];
    const f = fakeFetcher(
      [
        [/jql=assignee/, (p) =>
          p.includes('nextPageToken')
            ? { body: { issues: [issue('PLAT-2')], isLast: true } }
            : { body: { issues: [issue('PLAT-1')], nextPageToken: 'tok', isLast: false } }],
        [/jql=reporter/, () => ({ body: { issues: [issue('PLAT-1')], isLast: true } })],
        [/jql=watcher/, () => ({ body: { issues: [], isLast: true } })],
      ],
      log,
    );
    const r = await collectIssues(f, ME, { siteUrl: SITE, now: NOW });
    expect(r.items.map((i) => i.ref).sort()).toEqual(['issue:PLAT-1', 'issue:PLAT-2']);
    expect(r.items.find((i) => i.key === 'PLAT-1')!.roles.sort()).toEqual(['assignee', 'reporter']);
    expect(log.some((p) => p.includes('nextPageToken=tok'))).toBe(true);
    expect(log.every((p) => p.startsWith('/rest/api/3/search/jql'))).toBe(true);
  });

  it('reads open assigned work in its own query, so many finished issues cannot push it past the cap', async () => {
    const f = fakeFetcher([
      [/statusCategory%20%3D%20Done|statusCategory = Done/, () => ({ body: { issues: [issue('OLD-1'), issue('OLD-2')], nextPageToken: 'more', isLast: false } })],
      [/jql=assignee/, () => ({ body: { issues: [issue('LIVE-1'), issue('LIVE-2')], nextPageToken: 'more', isLast: false } })],
      [/jql=(reporter|watcher)/, () => ({ body: { issues: [], isLast: true } })],
    ]);
    const r = await collectIssues(f, ME, { siteUrl: SITE, now: NOW, maxIssuesPerQuery: 2 });
    expect(r.items.map((i) => i.key)).toContain('LIVE-1');
    expect(r.warnings.join(' ')).toMatch(/first 2 finished issues/);
    expect(r.warnings.join(' ')).toMatch(/first 2 open issues/);
  });

  it('marks done issues as not open and records links', async () => {
    const done = issue('OPS-9', {
      status: { name: 'Done', statusCategory: { key: 'done' } },
      issuelinks: [{ type: { name: 'Blocks', outward: 'blocks' }, outwardIssue: { key: 'OPS-10' } }],
    });
    const f = fakeFetcher([[/search\/jql/, () => ({ body: { issues: [done], isLast: true } })]]);
    const r = await collectIssues(f, ME, { siteUrl: SITE, now: NOW });
    const item = r.items[0];
    expect(item.open).toBe(false);
    expect(item.facts.links).toEqual([{ type: 'Blocks', direction: 'outward', label: 'blocks', key: 'OPS-10' }]);
    expect(item.url).toBe(`${SITE}/browse/OPS-9`);
  });

  it('warns when the cap is reached', async () => {
    const f = fakeFetcher([[/search\/jql/, () => ({ body: { issues: [issue('A-1'), issue('A-2')], nextPageToken: 'more', isLast: false } })]]);
    const r = await collectIssues(f, ME, { siteUrl: SITE, now: NOW, maxIssuesPerQuery: 2 });
    expect(r.warnings.length).toBeGreaterThan(0);
  });
});

describe('collectLeads', () => {
  it('finds project and component leads', async () => {
    const f = fakeFetcher([
      [/project\/search/, () => ({ body: { isLast: true, values: [
        { id: 1, key: 'PLAT', name: 'Platform', lead: { accountId: ME } },
        { id: 2, key: 'HR', name: 'HR', lead: { accountId: 'other' } },
      ] } })],
      [/project\/PLAT\/components/, () => ({ body: [{ id: 7, name: 'API', leadAccountId: ME }] })],
      [/project\/HR\/components/, () => ({ status: 403 })],
    ]);
    const r = await collectLeads(f, ME, { siteUrl: SITE, now: NOW });
    expect(r.items.map((i) => i.ref)).toEqual(['project:PLAT', 'component:7']);
    expect(r.hidden).toBe(1);
  });
});

describe('collectFiltersAndDashboards', () => {
  it('marks dashboards as not transferable', async () => {
    const f = fakeFetcher([
      [/filter\/search/, () => ({ body: { values: [{ id: 10, name: 'My open bugs' }] } })],
      [/dashboard\/search/, () => ({ body: { values: [{ id: 20, name: 'Ops board' }] } })],
    ]);
    const r = await collectFiltersAndDashboards(f, ME, { siteUrl: SITE, now: NOW });
    expect(r.items.find((i) => i.type === 'dashboard')!.facts.transferable).toBe(false);
    expect(r.items.find((i) => i.type === 'filter')!.roles).toEqual(['filter-owner']);
  });
});

describe('collectPendingApprovals', () => {
  it('keeps only approvals pending on this person', async () => {
    const f = fakeFetcher([
      [/search\/jql/, () => ({ body: { issues: [issue('ITS-1'), issue('ITS-2')], isLast: true } })],
      [/request\/ITS-1\/approval/, () => ({ body: { values: [{ id: 1, name: 'Manager approval', finalDecision: 'pending',
        approvers: [{ approver: { accountId: ME }, approverDecision: 'pending' }, { approver: { accountId: 'x' }, approverDecision: 'pending' }] }] } })],
      [/request\/ITS-2\/approval/, () => ({ body: { values: [{ id: 2, finalDecision: 'pending',
        approvers: [{ approver: { accountId: 'x' }, approverDecision: 'pending' }] }] } })],
    ]);
    const r = await collectPendingApprovals(f, ME, { siteUrl: SITE, now: NOW });
    expect(r.items).toHaveLength(1);
    expect(r.items[0].ref).toBe('approval:ITS-1:1');
    expect(r.items[0].facts.otherApprovers).toEqual(['x']);
  });

  it('returns nothing when the site has no approval statuses (JQL 400)', async () => {
    const f = fakeFetcher([[/search\/jql/, () => ({ status: 400 })]]);
    const r = await collectPendingApprovals(f, ME, { siteUrl: SITE, now: NOW });
    expect(r.items).toEqual([]);
  });
});

describe('Confluence', () => {
  it('collects pages by role, follows cursor links, and uses content/search', async () => {
    const log: string[] = [];
    const page = (id: string) => ({ id, title: `Page ${id}`, status: 'current', space: { key: 'ENG' }, _links: { webui: `/spaces/ENG/pages/${id}` } });
    const f = fakeFetcher(
      [
        [/cursor=c2/, () => ({ body: { results: [page('2')] } })],
        [/owner/, () => ({ body: { results: [page('1')], _links: { next: '/rest/api/content/search?cql=x&cursor=c2' } } })],
        [/creator|contributor/, () => ({ body: { results: [page('1')] } })],
      ],
      log,
    );
    const r = await collectPages(f, ME, { siteUrl: SITE, now: NOW });
    expect(r.items.map((i) => i.ref).sort()).toEqual(['page:1', 'page:2']);
    expect(r.items.find((i) => i.id === '1')!.roles.sort()).toEqual(['page-contributor', 'page-creator', 'page-owner']);
    expect(log.every((p) => p.startsWith('/wiki/rest/api/content/search'))).toBe(true);
    expect(r.items[0].url.startsWith(`${SITE}/wiki/spaces/ENG`)).toBe(true);
  });

  it('enriches pages with owner, last editor and recent editors', async () => {
    const f = fakeFetcher([
      [/versions/, () => ({ body: { results: [{ authorId: ME }, { authorId: ME }, { authorId: 'x' }] } })],
      [/api\/v2\/pages\/1$/, () => ({ body: { ownerId: ME, authorId: 'x', version: { authorId: ME, number: 3 } } })],
    ]);
    const items = [{ ref: 'page:1', type: 'page' as const, id: '1', title: 't', url: 'u', roles: ['page-owner' as const], open: true, area: 'ENG', facts: {}, fetchedAt: NOW() }];
    await enrichPages(f, ME, items, { siteUrl: SITE });
    expect(items[0].facts).toMatchObject({ ownerId: ME, lastEditorId: ME, recentEditorIds: [ME, ME, 'x'], versionCount: 3 });
    expect(items[0].roles).toContain('page-last-editor');
  });
});

describe('mergeResults (property)', () => {
  it('never loses or invents items, and unions roles', () => {
    const roleArb = fc.constantFrom('assignee', 'reporter', 'watcher', 'page-owner' as const);
    const itemArb = fc.record({ n: fc.integer({ min: 1, max: 8 }), role: roleArb });
    fc.assert(
      fc.property(fc.array(fc.array(itemArb, { maxLength: 10 }), { maxLength: 4 }), (groups) => {
        const results = groups.map((g) => ({
          hidden: 0,
          warnings: [],
          items: g.map(({ n, role }) => ({ ref: `issue:A-${n}`, type: 'issue' as const, id: `${n}`, title: '', url: '', roles: [role as any], open: true, area: 'A', facts: {}, fetchedAt: '' })),
        }));
        const merged = mergeResults(...results);
        const inputRefs = new Set(results.flatMap((r) => r.items.map((i) => i.ref)));
        expect(new Set(merged.items.map((i) => i.ref))).toEqual(inputRefs);
        for (const item of merged.items) {
          const expected = new Set(results.flatMap((r) => r.items.filter((i) => i.ref === item.ref).flatMap((i) => i.roles)));
          expect(new Set(item.roles)).toEqual(expected);
        }
      }),
    );
  });
});
