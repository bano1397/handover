// Proposed changes and the transition plan page. Pure: snapshot + choices in, changes/page out.
import { Item } from '../domain/types';
import { Risk, RULES } from './risks';

export interface SuccessorChoice {
  accountId: string;
  name: string;
}

/** Area -> chosen successor. The key '*' is the default for areas without their own choice. */
export type Choices = Record<string, SuccessorChoice>;

export type ChangeKind = 'reassign' | 'filterOwner' | 'manual';
export type ChangeStatus = 'proposed' | 'approved' | 'rejected' | 'executing' | 'executed' | 'failed' | 'manual';

export interface ProposedChange {
  id: string;
  kind: ChangeKind;
  itemRef: string;
  title: string;
  url: string;
  area: string;
  fromAccountId: string;
  to?: SuccessorChoice;
  /** What a person must do by hand (manual tasks only). */
  task?: string;
  status: ChangeStatus;
  decidedBy?: string;
  decidedAt?: string;
  result?: string;
  /** For leave mode: true when this change is a hand-back of an earlier executed change. */
  handBack?: boolean;
}

export const successorFor = (choices: Choices, area: string): SuccessorChoice | undefined => choices[area] ?? choices['*'];

const MANUAL_TASK: Partial<Record<Item['type'], string>> = {
  dashboard: 'Copy the dashboard or change its owner by hand (Jira has no API for dashboard owner).',
  approval: 'Approve or decline this request, or ask a service desk admin to change the approver.',
  project: 'Ask a Jira admin to change the project lead.',
  component: 'Change the component lead in project settings.',
};

/**
 * Builds the change list. Open issues assigned to the subject are reassigned and filters
 * change owner, where a successor was chosen; everything else becomes a manual task.
 */
export function proposeChanges(subjectAccountId: string, items: Item[], choices: Choices): ProposedChange[] {
  const out: ProposedChange[] = [];
  for (const i of items) {
    const base = { itemRef: i.ref, title: i.title, url: i.url, area: i.area, fromAccountId: subjectAccountId };
    const to = successorFor(choices, i.area);
    if (i.type === 'issue' && i.open && i.roles.includes('assignee')) {
      if (to) out.push({ ...base, id: `reassign:${i.ref}`, kind: 'reassign', to, status: 'proposed' });
    } else if (i.type === 'filter' && i.roles.includes('filter-owner')) {
      if (to) out.push({ ...base, id: `filterOwner:${i.ref}`, kind: 'filterOwner', to, status: 'proposed' });
    } else if (MANUAL_TASK[i.type] && (i.type !== 'approval' || i.roles.includes('approver'))) {
      out.push({ ...base, id: `manual:${i.ref}`, kind: 'manual', to, task: MANUAL_TASK[i.type], status: 'manual' });
    } else if (i.type === 'page' && i.roles.includes('page-owner')) {
      out.push({ ...base, id: `manual:${i.ref}`, kind: 'manual', to, task: 'Change the page owner in Confluence (page menu, Owner).', status: 'manual' });
    }
  }
  return out;
}

/** Leave mode: hand back only what this handover actually moved. */
export function proposeHandBack(changes: ProposedChange[]): ProposedChange[] {
  return changes
    .filter((c) => c.status === 'executed' && (c.kind === 'reassign' || c.kind === 'filterOwner') && c.to && !c.handBack)
    .map((c) => ({
      id: `handback:${c.id}`,
      kind: c.kind,
      itemRef: c.itemRef,
      title: c.title,
      url: c.url,
      area: c.area,
      fromAccountId: c.to!.accountId,
      to: { accountId: c.fromAccountId, name: 'returning person' },
      status: 'proposed' as const,
      handBack: true,
    }));
}

/** Merges a fresh proposal into the stored list without losing decisions already made. */
export function mergeProposals(existing: ProposedChange[], fresh: ProposedChange[]): ProposedChange[] {
  const byId = new Map(existing.map((c) => [c.id, c]));
  const out: ProposedChange[] = [];
  for (const f of fresh) {
    const old = byId.get(f.id);
    if (!old) out.push(f);
    else if (old.status === 'proposed' || old.status === 'manual') out.push({ ...f, status: f.status }); // new successor applies
    else out.push(old); // decided, running or done: keep as is
    byId.delete(f.id);
  }
  for (const old of byId.values()) if (old.status !== 'proposed' || old.handBack) out.push(old); // keep decided ones and waiting hand-backs
  return out;
}

export type Decision = 'approve' | 'reject';

/** Only proposed changes can be decided; everything else is returned unchanged. */
export function decide(changes: ProposedChange[], ids: string[] | 'all', decision: Decision, actor: string, now: string): { changes: ProposedChange[]; decided: string[] } {
  const want = ids === 'all' ? null : new Set(ids);
  const decided: string[] = [];
  const next = changes.map((c) => {
    if (c.status !== 'proposed' || (want && !want.has(c.id))) return c;
    decided.push(c.id);
    return { ...c, status: decision === 'approve' ? ('approved' as const) : ('rejected' as const), decidedBy: actor, decidedAt: now };
  });
  return { changes: next, decided };
}

// ---- Confluence page (storage format) --------------------------------------------------

const esc = (s: unknown) =>
  String(s ?? '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
const link = (url: string, text: string) => `<a href="${esc(url)}">${esc(text)}</a>`;

/** R4 ("no successor chosen yet") no longer applies once a successor is chosen for its area. */
export function withoutChosenLeads(risks: Risk[], items: Item[], choices: Choices): Risk[] {
  const areaOf = new Map(items.map((i) => [i.ref, i.area]));
  return risks.filter((r) => r.rule !== 'R4' || !successorFor(choices, areaOf.get(r.itemRefs[0]) ?? ''));
}

export interface PlanInput {
  subjectName: string;
  mode: string;
  effectiveDate: string;
  returnDate?: string;
  items: Item[];
  risks: Risk[];
  choices: Choices;
  changes: ProposedChange[];
  aiSummary?: string;
  generatedAt: string;
}

export function renderPlanPage(p: PlanInput): { title: string; body: string } {
  const byRef = new Map(p.items.map((i) => [i.ref, i]));
  p = { ...p, risks: withoutChosenLeads(p.risks, p.items, p.choices) };
  const open = p.items.filter((i) => i.open).length;
  const areas = [...new Set(p.items.map((i) => i.area))].sort();
  const title = `Handover plan: ${p.subjectName} (${p.mode}, ${p.effectiveDate})`;
  const parts: string[] = [];

  parts.push(`<h2>Summary</h2>`);
  parts.push(
    `<p>${esc(p.subjectName)}: ${esc(p.mode)} from ${esc(p.effectiveDate)}${p.returnDate ? `, returning ${esc(p.returnDate)}` : ''}. ` +
      `${p.items.length} responsibilities found (${open} open), ${p.risks.length} risks, ` +
      `${p.changes.filter((c) => c.kind !== 'manual').length} automatic changes proposed and ${p.changes.filter((c) => c.kind === 'manual').length} manual tasks.</p>`,
  );
  parts.push(`<p><em>Every item below was read from Jira or Confluence on ${esc(p.generatedAt)}. Risks are inferred by fixed rules.</em></p>`);

  parts.push(`<h2>Inventory by area</h2>`);
  parts.push(`<table><tbody><tr><th>Area</th><th>Items</th><th>Open</th><th>Successor</th></tr>`);
  for (const a of areas) {
    const inA = p.items.filter((i) => i.area === a);
    const s = successorFor(p.choices, a);
    parts.push(`<tr><td>${esc(a)}</td><td>${inA.length}</td><td>${inA.filter((i) => i.open).length}</td><td>${s ? esc(s.name) : 'Not chosen'}</td></tr>`);
  }
  parts.push(`</tbody></table>`);

  parts.push(`<h2>Risks</h2>`);
  if (p.risks.length === 0) parts.push(`<p>No risks found by the rules.</p>`);
  else {
    parts.push(`<ul>`);
    for (const r of p.risks.slice(0, 60)) {
      const ev = r.itemRefs.slice(0, 5).map((ref) => byRef.get(ref)).filter(Boolean).map((i) => link(i!.url, i!.key ?? i!.title));
      const more = r.itemRefs.length > 5 ? ` and ${r.itemRefs.length - 5} more` : '';
      parts.push(`<li><strong>${esc(r.severity.toUpperCase())} ${esc(r.rule)} ${esc(r.name)}:</strong> ${esc(r.explanation)} <em>Why it matters: ${esc(r.why ?? RULES[r.rule]?.why ?? '')}</em> Evidence: ${ev.join(', ')}${more}</li>`);
    }
    parts.push(`</ul>`);
    if (p.risks.length > 60) parts.push(`<p>${p.risks.length - 60} more risks are listed in the Handover app.</p>`);
  }

  parts.push(`<h2>Changes</h2>`);
  const auto = p.changes.filter((c) => c.kind !== 'manual');
  if (auto.length === 0) parts.push(`<p>No automatic changes. Choose successors in the Handover app to propose them.</p>`);
  else {
    parts.push(`<table><tbody><tr><th>Item</th><th>Change</th><th>To</th><th>Status</th></tr>`);
    for (const c of auto.slice(0, 200)) {
      parts.push(`<tr><td>${link(c.url, c.title)}</td><td>${c.kind === 'reassign' ? 'Reassign issue' : 'Change filter owner'}</td><td>${esc(c.to?.name ?? '')}</td><td>${esc(c.status)}</td></tr>`);
    }
    parts.push(`</tbody></table>`);
    if (auto.length > 200) parts.push(`<p>${auto.length - 200} more changes are listed in the Handover app.</p>`);
  }

  parts.push(`<h2>Manual checklist</h2>`);
  const manual = p.changes.filter((c) => c.kind === 'manual');
  if (manual.length === 0) parts.push(`<p>Nothing to do by hand.</p>`);
  else {
    parts.push(`<ac:task-list>`);
    for (const c of manual.slice(0, 200)) {
      parts.push(`<ac:task><ac:task-status>incomplete</ac:task-status><ac:task-body>${link(c.url, c.title)}: ${esc(c.task)}</ac:task-body></ac:task>`);
    }
    parts.push(`</ac:task-list>`);
    if (manual.length > 200) parts.push(`<p>${manual.length - 200} more manual tasks are listed in the Handover app.</p>`);
  }

  parts.push(`<h2>AI summary</h2>`);
  parts.push(
    p.aiSummary?.trim()
      ? `<p><em>Written by Rovo from the facts above. Check it against them.</em></p><p>${esc(p.aiSummary.trim())}</p>`
      : `<p><em>No AI summary was added. Ask Handover Agent in Rovo Chat to draft one.</em></p>`,
  );
  return { title, body: parts.join('\n') };
}
