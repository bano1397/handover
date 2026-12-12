// Gathers successor signals for the top areas, then runs the pure risk and successor engines.
import { Item } from '../domain/types';
import { Fetcher, getJson, isHiddenStatus, q } from '../collectors/http';
import { AreaSignals, isEligible, projectSignals, spaceSignals } from '../collectors/signals';
import { evaluateRisks, Risk, RuleStatus } from '../engine/risks';
import { Candidate, peopleOnItem, rankAreas, scoreArea } from '../engine/successors';

export interface Analysis {
  risks: Risk[];
  rules: RuleStatus[];
  successors: Array<{ area: string; kind: 'project' | 'space'; candidates: Candidate[] }>;
  teamSource: 'twg' | 'none';
  warnings: string[];
}

/** Returns team ids per account, or null if Teamwork Graph is not available. */
export type TeamsLookup = (accountIds: string[], names?: Record<string, string>) => Promise<Record<string, string[]> | null>;

const PRELIM_POOL = 8;

export async function analyze(opts: {
  subjectAccountId: string;
  items: Item[];
  jira: Fetcher;
  confluence: Fetcher;
  teams?: TeamsLookup;
  maxAreas?: number;
  successorChosenAreas?: string[];
}): Promise<Analysis> {
  const { subjectAccountId: subject, items, jira, confluence } = opts;
  const warnings: string[] = [];
  const { risks, rules } = evaluateRisks(items, { subjectAccountId: subject, successorChosenAreas: opts.successorChosenAreas });

  const areas: AreaSignals[] = [];
  for (const area of rankAreas(items, opts.maxAreas ?? 6)) {
    const inArea = items.filter((i) => i.area === area);
    const isSpace = inArea.filter((i) => i.type === 'page').length > inArea.length / 2;
    try {
      areas.push(isSpace ? await spaceSignals(confluence, area) : await projectSignals(jira, area));
    } catch (e) {
      if (isHiddenStatus(e)) warnings.push(`Could not read activity in ${area}.`);
      else throw e;
    }
  }

  // Add people who share items with the subject but had no recent activity in the area.
  for (const a of areas) {
    for (const item of items.filter((i) => i.area === a.area)) {
      for (const id of peopleOnItem(item, subject)) {
        a.people[id] ??= { accountId: id, name: id, recentRefs: [], openAssigned: 0, leadsComponent: false };
      }
    }
  }

  const allIds = [...new Set(areas.flatMap((a) => Object.keys(a.people)))].filter((id) => id !== subject);
  let teams: Record<string, string[]> | null = null;
  const teamNames: Record<string, string> = {};
  if (opts.teams) {
    try {
      teams = await opts.teams([subject, ...allIds.slice(0, 60)], teamNames);
    } catch {
      teams = null;
    }
  }
  if (!teams) warnings.push('Team data from Teamwork Graph was not available, so "Same team" scores 0 for everyone.');

  const successors: Analysis['successors'] = [];
  for (const a of areas) {
    // First pass ranks everyone as if eligible; only the top few are checked, to limit API calls.
    for (const p of Object.values(a.people)) p.eligible = true;
    const prelim = scoreArea({ subjectAccountId: subject, items, areas, teams, teamNames }, a, PRELIM_POOL);
    for (const p of Object.values(a.people)) p.eligible = undefined;
    for (const c of prelim) {
      const person = a.people[c.accountId];
      person.eligible = await isEligible(jira, a, c.accountId);
      if (person.eligible && person.name === person.accountId) {
        try {
          const u = await getJson(jira, `/rest/api/3/user?accountId=${q(c.accountId)}`);
          person.name = u.displayName ?? person.name;
        } catch {
          /* keep the id as the name */
        }
      }
    }
    successors.push({ area: a.area, kind: a.kind, candidates: scoreArea({ subjectAccountId: subject, items, areas, teams, teamNames }, a, 3) });
  }

  return { risks, rules, successors, teamSource: teams ? 'twg' : 'none', warnings };
}
