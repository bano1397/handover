// Successor scoring from plans/design.md section 3. Pure: facts in, ranked candidates out.
//   score = 3*shared(cap 10) + 2*recent(cap 5) + 2*same_team + 1*fit - 3*load_penalty
import { Item } from '../domain/types';
import { AreaSignals } from '../collectors/signals';

export interface BreakdownLine {
  label: string;
  points: number;
  itemRefs: string[];
  detail?: string;
}

export interface Candidate {
  area: string;
  accountId: string;
  name: string;
  score: number;
  breakdown: BreakdownLine[];
  openAssigned: number;
  source: 'twg' | 'rest' | 'mixed';
}

export interface SuccessorInput {
  subjectAccountId: string;
  items: Item[];
  areas: AreaSignals[];
  /** Team ids per account from Teamwork Graph; null when TWG was not available. */
  teams: Record<string, string[]> | null;
  /** Team display names by team id, when Teamwork Graph returned them. */
  teamNames?: Record<string, string>;
}

const arr = (v: unknown): string[] => (Array.isArray(v) ? v.filter((x) => typeof x === 'string') : []);

/** People (other than the subject) who hold a role on an item, from facts we read. */
export function peopleOnItem(item: Item, subject: string): string[] {
  const f = item.facts;
  const ids = new Set<string>([
    // Reporter is left out on purpose: bulk imports and automation fill it in without real involvement.
    ...arr([f.assigneeId, f.ownerId, f.creatorId, f.lastEditorId]),
    ...arr(f.otherPeople),
    ...arr(f.recentEditorIds),
  ]);
  ids.delete(subject);
  return [...ids];
}

export function median(xs: number[]): number {
  if (xs.length === 0) return 0;
  const s = [...xs].sort((a, b) => a - b);
  const m = Math.floor(s.length / 2);
  return s.length % 2 ? s[m] : (s[m - 1] + s[m]) / 2;
}

export const SHARED_CAP = 10;
export const RECENT_CAP = 5;

/** Automation accounts (e.g. "field-demo-bot") are not people who can take over work. */
export const isAutomationName = (name: string) => /(^|[\s_\-.])bot($|[\s_\-.])|automation/i.test(name);

/** "Platform, Design (Teamwork Graph)" when names are known, else a count. */
export function teamDetail(overlap: string[], names?: Record<string, string>): string {
  if (overlap.length === 0) return 'No shared team (Teamwork Graph)';
  const named = overlap.map((t) => names?.[t]).filter((n): n is string => !!n);
  if (named.length === 0) return `${overlap.length} shared team(s) (Teamwork Graph)`;
  const shown = named.slice(0, 2).join(', ');
  const more = overlap.length - Math.min(named.length, 2);
  return `${shown}${more > 0 ? ` and ${more} more` : ''} (Teamwork Graph)`;
}

export function scoreArea(input: SuccessorInput, area: AreaSignals, top = 3): Candidate[] {
  const subject = input.subjectAccountId;
  const areaItems = input.items.filter((i) => i.area === area.area);
  const shared: Record<string, string[]> = {};
  for (const item of areaItems) for (const id of peopleOnItem(item, subject)) (shared[id] ??= []).push(item.ref);

  const loads = Object.values(area.people).map((p) => p.openAssigned).filter((n) => n > 0);
  const med = median(loads);
  const myTeams = new Set(input.teams?.[subject] ?? []);

  const ids = new Set([...Object.keys(area.people), ...Object.keys(shared)]);
  ids.delete(subject);

  const out: Candidate[] = [];
  for (const id of ids) {
    const p = area.people[id];
    if (p?.eligible === false) continue;
    if (!p || p.eligible !== true) continue; // only people we confirmed as eligible
    if (isAutomationName(p.name)) continue;
    const sharedRefs = [...new Set(shared[id] ?? [])].slice(0, SHARED_CAP);
    const recentRefs = p.recentRefs.slice(0, RECENT_CAP);
    const teamOverlap = input.teams ? (input.teams[id] ?? []).filter((t) => myTeams.has(t)) : [];
    const fitRefs =
      area.kind === 'project'
        ? p.leadsComponent ? [`project:${area.area}`] : []
        : areaItems.filter((i) => i.facts.ownerId === id || i.facts.creatorId === id).map((i) => i.ref);
    const overloaded = med > 0 && p.openAssigned > 2 * med;

    const breakdown: BreakdownLine[] = [
      { label: 'Shared items', points: 3 * sharedRefs.length, itemRefs: sharedRefs },
      { label: 'Recent activity (90 days)', points: 2 * recentRefs.length, itemRefs: recentRefs },
      {
        label: 'Same team',
        points: teamOverlap.length > 0 ? 2 : 0,
        itemRefs: [],
        detail: input.teams ? teamDetail(teamOverlap, input.teamNames) : 'Team data not available',
      },
      { label: area.kind === 'project' ? 'Leads a component here' : 'Owns or created related pages', points: fitRefs.length > 0 ? 1 : 0, itemRefs: fitRefs },
      {
        label: 'Workload',
        points: overloaded ? -3 : 0,
        itemRefs: [],
        detail: `${p.openAssigned} open issues assigned here (median ${med})`,
      },
    ];
    const score = breakdown.reduce((s, b) => s + b.points, 0);
    if (sharedRefs.length === 0 && recentRefs.length === 0) continue;
    out.push({
      area: area.area,
      accountId: id,
      name: p.name,
      score,
      breakdown,
      openAssigned: p.openAssigned,
      source: input.teams ? (teamOverlap.length > 0 ? 'mixed' : 'rest') : 'rest',
    });
  }
  out.sort((a, b) => b.score - a.score || a.openAssigned - b.openAssigned || a.accountId.localeCompare(b.accountId));
  return out.slice(0, top);
}

/** Areas worth recommending for, most items first. */
export function rankAreas(items: Item[], max = 6): string[] {
  const counts = new Map<string, number>();
  for (const i of items) if (i.area && i.area !== 'unknown' && i.type !== 'approval') counts.set(i.area, (counts.get(i.area) ?? 0) + 1);
  return [...counts.entries()].sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0])).slice(0, max).map(([a]) => a);
}
