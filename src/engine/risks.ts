// Risk rules R1-R7 from plans/design.md. Pure: items in, risks out. No I/O, no AI.
// Every risk cites the items it came from, and only items that exist in the input.
import { Item } from '../domain/types';

export type Severity = 'high' | 'medium' | 'low';
export type RuleId = 'R1' | 'R2' | 'R3' | 'R4' | 'R5' | 'R6' | 'R7';

export interface Risk {
  id: string;
  rule: RuleId;
  name: string;
  severity: Severity;
  itemRefs: string[];
  kind: 'inferred';
  explanation: string;
  /** One plain sentence on why this matters to the team. */
  why?: string;
}

export interface RuleStatus {
  rule: RuleId;
  name: string;
  evaluated: boolean;
  /** Why a rule could not be checked, or how much of the data it covered. */
  note?: string;
}

export interface RiskContext {
  subjectAccountId: string;
  /** Areas (project keys) where a successor has already been chosen. */
  successorChosenAreas?: string[];
}

export const RULES: Record<RuleId, { name: string; severity: Severity; why: string }> = {
  R1: { name: 'Sole knowledge holder', severity: 'high', why: 'If nobody else has worked on this, the knowledge leaves with the person and the team has to rediscover it.' },
  R2: { name: 'Orphaned open work', severity: 'high', why: 'Open work with no owner stops moving, and nobody is told when it is late.' },
  R3: { name: 'Stuck approval', severity: 'high', why: 'Requests waiting for this person cannot go ahead until someone else can approve them.' },
  R4: { name: 'Sole lead', severity: 'medium', why: 'New issues and questions in this area keep going to someone who is no longer there.' },
  R5: { name: 'Untransferable item', severity: 'medium', why: 'Some items cannot be moved by the app, so they need a manual step or they stay with the person.' },
  R6: { name: 'Undocumented work', severity: 'low', why: 'Work without a linked page is hard for a successor to understand and pick up.' },
  R7: { name: 'Watched-only knowledge', severity: 'low', why: 'Updates the person was quietly following will stop reaching anyone.' },
};

const SEVERITY_ORDER: Record<Severity, number> = { high: 0, medium: 1, low: 2 };
const HIGH_PRIORITY = new Set(['Highest', 'High', 'Critical', 'Blocker']);

const arr = (v: unknown): string[] => (Array.isArray(v) ? v.filter((x) => typeof x === 'string') : []);

export function evaluateRisks(items: Item[], ctx: RiskContext): { risks: Risk[]; rules: RuleStatus[] } {
  const me = ctx.subjectAccountId;
  const risks: Risk[] = [];
  const add = (rule: RuleId, refs: string[], explanation: string) =>
    risks.push({ id: `${rule}:${refs[0]}`, rule, name: RULES[rule].name, severity: RULES[rule].severity, itemRefs: refs, kind: 'inferred', explanation, why: RULES[rule].why });

  const pages = items.filter((i) => i.type === 'page');
  const openIssues = items.filter((i) => i.type === 'issue' && i.open);

  // Which pages are linked from an open issue (Jira remote links) or another scanned page.
  const linkedFrom = new Map<string, string[]>();
  for (const issue of openIssues) {
    for (const pid of arr(issue.facts.confluencePageIds)) {
      const ref = `page:${pid}`;
      linkedFrom.set(ref, [...(linkedFrom.get(ref) ?? []), issue.ref]);
    }
  }
  for (const page of pages) {
    for (const pid of arr(page.facts.linkedPageIds)) {
      const ref = `page:${pid}`;
      if (ref !== page.ref) linkedFrom.set(ref, [...(linkedFrom.get(ref) ?? []), page.ref]);
    }
  }
  const known = new Set(items.map((i) => i.ref));

  // R1: the subject wrote every one of the page's recent versions, and something links to it.
  for (const page of pages) {
    const editors = arr(page.facts.recentEditorIds);
    if (editors.length === 0 || !editors.every((e) => e === me)) continue;
    const from = (linkedFrom.get(page.ref) ?? []).filter((r) => known.has(r));
    if (from.length === 0) continue;
    add('R1', [page.ref, ...from], `Only this person wrote the last ${editors.length} version(s) of this page, and ${from.length} open item(s) link to it.`);
  }

  // R2: high-priority open work where nobody else has commented, changed or logged work.
  for (const issue of openIssues) {
    if (!issue.roles.includes('assignee') || !HIGH_PRIORITY.has(issue.priority ?? '')) continue;
    if (issue.facts.detailRead !== true) continue;
    if (arr(issue.facts.otherPeople).length === 0) {
      add('R2', [issue.ref], `${issue.priority} priority and open, and no one else has commented on, changed or logged work on it.`);
    }
  }

  // R3: pending approvals waiting on this person.
  for (const a of items.filter((i) => i.type === 'approval' && i.roles.includes('approver'))) {
    add('R3', [a.ref], 'A service request is waiting for this person to approve or decline.');
  }

  // R4: leads with no successor chosen yet, one risk per area.
  const chosen = new Set(ctx.successorChosenAreas ?? []);
  const leadsByArea = new Map<string, Item[]>();
  for (const l of items.filter((i) => (i.type === 'project' && i.roles.includes('project-lead')) || (i.type === 'component' && i.roles.includes('component-lead')))) {
    if (!chosen.has(l.area)) leadsByArea.set(l.area, [...(leadsByArea.get(l.area) ?? []), l]);
  }
  for (const [area, ls] of [...leadsByArea.entries()].sort()) {
    const projects = ls.filter((l) => l.type === 'project').length;
    const comps = ls.length - projects;
    const what = [projects ? 'the project lead' : '', comps ? `lead of ${comps} component(s)` : ''].filter(Boolean).join(' and ');
    add('R4', ls.map((l) => l.ref), `In ${area} this person is ${what}, and no successor has been chosen yet.`);
  }

  // R5: things the app cannot move through an API; a person must do them by hand.
  const dashboards = items.filter((i) => i.type === 'dashboard' && i.roles.includes('dashboard-owner'));
  if (dashboards.length) {
    add('R5', dashboards.map((d) => d.ref), `${dashboards.length} dashboard(s) owned. Jira has no API to change a dashboard owner, so someone must copy or re-share them by hand.`);
  }
  const ownedPagesBySpace = new Map<string, Item[]>();
  for (const i of items) {
    if (i.type === 'page' && i.roles.includes('page-owner') && i.facts.ownerTransferable !== true) {
      ownedPagesBySpace.set(i.area, [...(ownedPagesBySpace.get(i.area) ?? []), i]);
    }
  }
  for (const [space, ps] of [...ownedPagesBySpace.entries()].sort()) {
    add('R5', ps.map((x) => x.ref), `${ps.length} page(s) owned in space ${space}. Page ownership is changed by hand in Confluence.`);
  }

  // R6: open epics with no linked Confluence page.
  for (const e of openIssues) {
    if (!e.facts.isEpic || !e.roles.includes('assignee') || e.facts.linksRead !== true) continue;
    if (arr(e.facts.confluencePageIds).length === 0) add('R6', [e.ref], 'Open epic with no linked Confluence page.');
  }

  // R7: only evaluated when watcher data exists for a page.
  let r7Data = 0;
  for (const page of pages) {
    if (!Array.isArray(page.facts.watcherIds)) continue;
    r7Data++;
    const w = arr(page.facts.watcherIds);
    if (w.length === 1 && w[0] === me && page.facts.lastEditorId === me) {
      add('R7', [page.ref], 'This person is the only watcher and the last editor of this page.');
    }
  }

  const issuesDetailed = openIssues.filter((i) => i.facts.detailRead === true).length;
  const highAssigned = openIssues.filter((i) => i.roles.includes('assignee') && HIGH_PRIORITY.has(i.priority ?? '')).length;
  const rules: RuleStatus[] = (Object.keys(RULES) as RuleId[]).map((rule) => {
    const base = { rule, name: RULES[rule].name, evaluated: true } as RuleStatus;
    if (rule === 'R2' && issuesDetailed < highAssigned) base.note = `Checked ${issuesDetailed} of ${highAssigned} high-priority open issues.`;
    if (rule === 'R7' && r7Data === 0) {
      base.evaluated = false;
      base.note = 'Not checked: Confluence has no public API that lists all watchers of a page.';
    }
    return base;
  });

  risks.sort((a, b) => SEVERITY_ORDER[a.severity] - SEVERITY_ORDER[b.severity] || a.id.localeCompare(b.id));
  return { risks, rules };
}
