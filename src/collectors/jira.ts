// Jira collector: everything a person is responsible for in Jira.
// Endpoints (see research/phase0-feasibility-report.md section 4):
//   GET /rest/api/3/search/jql            (enhanced search, nextPageToken paging)
//   GET /rest/api/3/project/search        (expand=lead)
//   GET /rest/api/3/project/{key}/components
//   GET /rest/api/3/filter/search?accountId=
//   GET /rest/api/3/dashboard/search?accountId=

import { CollectorResult, Item, Role, emptyResult, mergeResults } from '../domain/types';
import { Fetcher, getJson, isHiddenStatus, q } from './http';

const ISSUE_FIELDS = 'summary,status,priority,project,issuelinks,parent,assignee,reporter,updated,issuetype';

export interface JiraCollectorOptions {
  siteUrl: string;
  /** Upper bound on issues per role query, to keep scans inside Forge time limits. */
  maxIssuesPerQuery?: number;
  now?: () => string;
}

function issueItem(raw: any, role: Role, siteUrl: string, fetchedAt: string): Item {
  const f = raw.fields ?? {};
  const links = (f.issuelinks ?? []).map((l: any) => ({
    type: l.type?.name,
    direction: l.outwardIssue ? 'outward' : 'inward',
    label: l.outwardIssue ? l.type?.outward : l.type?.inward,
    key: (l.outwardIssue ?? l.inwardIssue)?.key,
  }));
  return {
    ref: `issue:${raw.key}`,
    type: 'issue',
    id: String(raw.id),
    key: raw.key,
    title: f.summary ?? raw.key,
    url: `${siteUrl}/browse/${raw.key}`,
    roles: [role],
    open: f.status?.statusCategory?.key !== 'done',
    priority: f.priority?.name,
    status: f.status?.name,
    area: f.project?.key ?? 'unknown',
    facts: {
      links,
      parentKey: f.parent?.key,
      assigneeId: f.assignee?.accountId,
      reporterId: f.reporter?.accountId,
      updated: f.updated,
      issueType: f.issuetype?.name,
      isEpic: f.issuetype?.hierarchyLevel === 1 || f.issuetype?.name === 'Epic',
    },
    fetchedAt,
  };
}

/** Run one JQL query with nextPageToken paging, up to `cap` issues. */
export async function searchIssues(
  fetcher: Fetcher,
  jql: string,
  cap: number,
): Promise<{ issues: any[]; capped: boolean }> {
  const issues: any[] = [];
  let token: string | undefined;
  do {
    const page = Math.min(100, cap - issues.length);
    const path =
      `/rest/api/3/search/jql?jql=${q(jql)}&fields=${q(ISSUE_FIELDS)}&maxResults=${page}` +
      (token ? `&nextPageToken=${q(token)}` : '');
    const res = await getJson(fetcher, path);
    issues.push(...(res.issues ?? []));
    token = res.isLast === false || res.nextPageToken ? res.nextPageToken : undefined;
  } while (token && issues.length < cap);
  return { issues, capped: Boolean(token) && issues.length >= cap };
}

export async function collectIssues(
  fetcher: Fetcher,
  accountId: string,
  opts: JiraCollectorOptions,
): Promise<CollectorResult> {
  if (!/^[A-Za-z0-9:\-]{1,128}$/.test(accountId)) throw new Error('Invalid account id.');
  const cap = opts.maxIssuesPerQuery ?? 500;
  const now = (opts.now ?? (() => new Date().toISOString()))();
  // Open work is what matters most; closed work is still useful evidence, so we read recent closed work too.
  const queries: Array<{ role: Role; jql: string }> = [
    // Open assigned work first, in its own query, so finished issues can never push it past the cap.
    { role: 'assignee', jql: `assignee = "${accountId}" AND statusCategory != Done ORDER BY priority DESC, updated DESC` },
    { role: 'assignee', jql: `assignee = "${accountId}" AND statusCategory = Done ORDER BY updated DESC` },
    { role: 'reporter', jql: `reporter = "${accountId}" AND statusCategory != Done ORDER BY updated DESC` },
    { role: 'watcher', jql: `watcher = "${accountId}" AND statusCategory != Done ORDER BY updated DESC` },
  ];
  const results: CollectorResult[] = [];
  for (const { role, jql } of queries) {
    const r = emptyResult();
    try {
      const { issues, capped } = await searchIssues(fetcher, jql, cap);
      r.items = issues.map((raw) => issueItem(raw, role, opts.siteUrl, now));
      if (capped) r.warnings.push(`Only the first ${cap} ${jql.includes('!= Done') ? 'open' : jql.includes('= Done') ? 'finished' : ''} issues were read for role "${role}".`.replace('  ', ' '));
    } catch (e) {
      if (isHiddenStatus(e)) r.hidden += 1;
      else throw e;
    }
    results.push(r);
  }
  return mergeResults(...results);
}

export async function collectLeads(
  fetcher: Fetcher,
  accountId: string,
  opts: JiraCollectorOptions,
): Promise<CollectorResult> {
  const now = (opts.now ?? (() => new Date().toISOString()))();
  const result = emptyResult();
  let startAt = 0;
  const projects: any[] = [];
  for (;;) {
    const page = await getJson(fetcher, `/rest/api/3/project/search?expand=lead&maxResults=50&startAt=${startAt}`);
    projects.push(...(page.values ?? []));
    if (page.isLast !== false || !page.values?.length) break;
    startAt += page.values.length;
  }
  for (const p of projects) {
    if (p.lead?.accountId === accountId) {
      result.items.push({
        ref: `project:${p.key}`,
        type: 'project',
        id: String(p.id),
        key: p.key,
        title: p.name,
        url: `${opts.siteUrl}/jira/projects/${p.key}`,
        roles: ['project-lead'],
        open: true,
        area: p.key,
        facts: { projectType: p.projectTypeKey },
        fetchedAt: now,
      });
    }
    try {
      const comps = await getJson(fetcher, `/rest/api/3/project/${q(p.key)}/components`);
      for (const c of comps ?? []) {
        if ((c.leadAccountId ?? c.lead?.accountId) === accountId) {
          result.items.push({
            ref: `component:${c.id}`,
            type: 'component',
            id: String(c.id),
            title: `${p.key} / ${c.name}`,
            url: `${opts.siteUrl}/jira/software/projects/${p.key}/components`,
            roles: ['component-lead'],
            open: true,
            area: p.key,
            facts: { projectKey: p.key },
            fetchedAt: now,
          });
        }
      }
    } catch (e) {
      if (isHiddenStatus(e)) result.hidden += 1;
      else throw e;
    }
  }
  return result;
}

export async function collectFiltersAndDashboards(
  fetcher: Fetcher,
  accountId: string,
  opts: JiraCollectorOptions,
): Promise<CollectorResult> {
  const now = (opts.now ?? (() => new Date().toISOString()))();
  const result = emptyResult();
  const filters = await getJson(fetcher, `/rest/api/3/filter/search?accountId=${q(accountId)}&maxResults=100`);
  for (const f of filters.values ?? []) {
    result.items.push({
      ref: `filter:${f.id}`,
      type: 'filter',
      id: String(f.id),
      title: f.name,
      url: `${opts.siteUrl}/issues/?filter=${f.id}`,
      roles: ['filter-owner'],
      open: true,
      area: 'filters',
      facts: {},
      fetchedAt: now,
    });
  }
  const dashboards = await getJson(fetcher, `/rest/api/3/dashboard/search?accountId=${q(accountId)}&maxResults=100`);
  for (const d of dashboards.values ?? []) {
    result.items.push({
      ref: `dashboard:${d.id}`,
      type: 'dashboard',
      id: String(d.id),
      title: d.name,
      url: `${opts.siteUrl}/jira/dashboards/${d.id}`,
      roles: ['dashboard-owner'],
      open: true,
      area: 'dashboards',
      // No API exists to transfer dashboard ownership, so this becomes a manual task.
      facts: { transferable: false },
      fetchedAt: now,
    });
  }
  return result;
}
