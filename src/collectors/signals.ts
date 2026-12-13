// Extra facts for the risk rules and successor scoring. Every value here is read from
// Jira or Confluence; nothing is guessed. Collection is capped so a scan stays bounded.
import { Item } from '../domain/types';
import { Fetcher, getJson, isHiddenStatus, q } from './http';
import { searchIssues } from './jira';

const HIGH = new Set(['Highest', 'High', 'Critical', 'Blocker']);

/** Confluence page id from a remote link URL, if it points at a Confluence page. */
export function confluencePageIdFromUrl(url: string | undefined): string | undefined {
  if (!url) return undefined;
  const m = url.match(/[?&]pageId=(\d+)/) ?? url.match(/\/wiki\/spaces\/[^/]+\/pages\/(\d+)/) ?? url.match(/\/pages\/(\d+)/);
  return m?.[1];
}

/**
 * For the subject's open assigned issues: people other than the subject who commented,
 * changed or logged work (rule R2), and Confluence pages linked from the issue (R1, R6).
 */
export async function enrichIssues(
  jira: Fetcher,
  accountId: string,
  items: Item[],
  opts: { maxDetail?: number; maxLinks?: number } = {},
): Promise<{ hidden: number; warnings: string[] }> {
  let hidden = 0;
  const warnings: string[] = [];
  const open = items.filter((i) => i.type === 'issue' && i.open && i.roles.includes('assignee'));

  const forDetail = open.filter((i) => HIGH.has(i.priority ?? '')).slice(0, opts.maxDetail ?? 60);
  for (const item of forDetail) {
    try {
      const raw = await getJson(jira, `/rest/api/3/issue/${q(item.key!)}?fields=comment,worklog&expand=changelog`);
      const people = new Set<string>();
      for (const c of raw.fields?.comment?.comments ?? []) if (c.author?.accountId) people.add(c.author.accountId);
      for (const w of raw.fields?.worklog?.worklogs ?? []) if (w.author?.accountId) people.add(w.author.accountId);
      for (const h of raw.changelog?.histories ?? []) if (h.author?.accountId) people.add(h.author.accountId);
      people.delete(accountId);
      item.facts = { ...item.facts, otherPeople: [...people], detailRead: true };
    } catch (e) {
      if (isHiddenStatus(e)) hidden++;
      else throw e;
    }
  }

  // Epics first, then the rest, so R6 is always covered within the cap.
  const forLinks = [...open.filter((i) => i.facts.isEpic), ...open.filter((i) => !i.facts.isEpic)].slice(0, opts.maxLinks ?? 120);
  for (const item of forLinks) {
    try {
      const links = await getJson(jira, `/rest/api/3/issue/${q(item.key!)}/remotelink`);
      const pageIds = (Array.isArray(links) ? links : []).map((l: any) => confluencePageIdFromUrl(l.object?.url)).filter(Boolean);
      item.facts = { ...item.facts, confluencePageIds: pageIds, linksRead: true };
    } catch (e) {
      if (isHiddenStatus(e)) hidden++;
      else throw e;
    }
  }
  if (open.length > forLinks.length) warnings.push(`Linked pages were read for ${forLinks.length} of ${open.length} open issues.`);
  return { hidden, warnings };
}

export interface PersonActivity {
  accountId: string;
  name: string;
  /** Item refs in the area the person touched in the last 90 days. */
  recentRefs: string[];
  /** Open issues assigned to the person in the area. */
  openAssigned: number;
  leadsComponent: boolean;
  eligible?: boolean;
}

export interface AreaSignals {
  area: string;
  kind: 'project' | 'space';
  people: Record<string, PersonActivity>;
}

const person = (map: Record<string, PersonActivity>, id: string, name: string) =>
  (map[id] ??= { accountId: id, name, recentRefs: [], openAssigned: 0, leadsComponent: false });

/** Activity of other people in one Jira project over the last 90 days, plus their open load. */
export async function projectSignals(jira: Fetcher, projectKey: string, cap = 200): Promise<AreaSignals> {
  const people: Record<string, PersonActivity> = {};
  const { issues: recent } = await searchIssues(jira, `project = "${projectKey}" AND updated >= -90d ORDER BY updated DESC`, cap);
  for (const i of recent) {
    for (const u of [i.fields?.assignee, i.fields?.reporter]) {
      if (u?.accountId && u.accountType !== 'app') {
        const p = person(people, u.accountId, u.displayName ?? u.accountId);
        const ref = `issue:${i.key}`;
        if (!p.recentRefs.includes(ref)) p.recentRefs.push(ref);
      }
    }
  }
  const { issues: open } = await searchIssues(jira, `project = "${projectKey}" AND statusCategory != Done AND assignee is not EMPTY`, 500);
  for (const i of open) {
    const u = i.fields?.assignee;
    if (u?.accountId) person(people, u.accountId, u.displayName ?? u.accountId).openAssigned++;
  }
  try {
    const comps = await getJson(jira, `/rest/api/3/project/${q(projectKey)}/components`);
    for (const c of Array.isArray(comps) ? comps : []) {
      if (c.lead?.accountId) person(people, c.lead.accountId, c.lead.displayName ?? c.lead.accountId).leadsComponent = true;
    }
  } catch (e) {
    if (!isHiddenStatus(e)) throw e;
  }
  return { area: projectKey, kind: 'project', people };
}

/** Editors of pages in one Confluence space over the last 90 days. */
export async function spaceSignals(confluence: Fetcher, spaceKey: string, cap = 100): Promise<AreaSignals> {
  const people: Record<string, PersonActivity> = {};
  if (!/^[A-Za-z0-9~_\-]{1,255}$/.test(spaceKey)) return { area: spaceKey, kind: 'space', people } as AreaSignals;
  const cql = `space = "${spaceKey}" and type = page and lastmodified >= now("-90d")`;
  const res = await getJson(confluence, `/wiki/rest/api/content/search?cql=${q(cql)}&limit=${Math.min(cap, 100)}&expand=version`);
  for (const p of res.results ?? []) {
    const by = p.version?.by;
    if (by?.accountId && by.accountType !== 'app') {
      const a = person(people, by.accountId, by.displayName ?? by.accountId);
      const ref = `page:${p.id}`;
      if (!a.recentRefs.includes(ref)) a.recentRefs.push(ref);
    }
  }
  return { area: spaceKey, kind: 'space', people };
}

/** Eligibility: assignable in the project (Jira), or an active user (Confluence spaces). */
export async function isEligible(jira: Fetcher, area: AreaSignals, accountId: string): Promise<boolean> {
  try {
    if (area.kind === 'project') {
      const r = await getJson(jira, `/rest/api/3/user/assignable/search?project=${q(area.area)}&accountId=${q(accountId)}`);
      return Array.isArray(r) && r.some((u: any) => u.accountId === accountId && u.active !== false);
    }
    const u = await getJson(jira, `/rest/api/3/user?accountId=${q(accountId)}`);
    return u?.active !== false && u?.accountType === 'atlassian';
  } catch (e) {
    if (isHiddenStatus(e)) return false;
    throw e;
  }
}
