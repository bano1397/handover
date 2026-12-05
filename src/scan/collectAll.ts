// Runs every collector for one person and merges the results into a single inventory.
import { CollectorResult, mergeResults } from '../domain/types';
import { Fetcher } from '../collectors/http';
import { collectFiltersAndDashboards, collectIssues, collectLeads } from '../collectors/jira';
import { collectPendingApprovals } from '../collectors/jsm';
import { collectPages, enrichPages } from '../collectors/confluence';
import { enrichIssues } from '../collectors/signals';

export interface ScanInput {
  accountId: string;
  siteUrl: string;
  jira: Fetcher;
  confluence: Fetcher;
  limits?: { issuesPerQuery?: number; pagesPerQuery?: number; approvalCandidates?: number; versionsToRead?: number; issueDetails?: number; issueLinks?: number };
  onProgress?: (step: string) => void;
}

export interface ScanOutput extends CollectorResult {
  steps: Array<{ step: string; ms: number; items: number }>;
}

export async function collectAll(input: ScanInput): Promise<ScanOutput> {
  const { accountId, siteUrl, jira, confluence, limits = {} } = input;
  const steps: ScanOutput['steps'] = [];
  const parts: CollectorResult[] = [];
  const run = async (step: string, fn: () => Promise<CollectorResult>) => {
    input.onProgress?.(step);
    const t = Date.now();
    const r = await fn();
    steps.push({ step, ms: Date.now() - t, items: r.items.length });
    parts.push(r);
  };
  await run('jira-issues', () => collectIssues(jira, accountId, { siteUrl, maxIssuesPerQuery: limits.issuesPerQuery }));
  await run('jira-leads', () => collectLeads(jira, accountId, { siteUrl }));
  await run('jira-filters-dashboards', () => collectFiltersAndDashboards(jira, accountId, { siteUrl }));
  await run('jsm-approvals', () => collectPendingApprovals(jira, accountId, { siteUrl, maxCandidates: limits.approvalCandidates }));
  await run('confluence-pages', () => collectPages(confluence, accountId, { siteUrl, maxPagesPerQuery: limits.pagesPerQuery }));
  const merged = mergeResults(...parts);
  input.onProgress?.('confluence-page-details');
  const t = Date.now();
  const { hidden } = await enrichPages(confluence, accountId, merged.items, { siteUrl, versionsToRead: limits.versionsToRead });
  steps.push({ step: 'confluence-page-details', ms: Date.now() - t, items: merged.items.filter((i) => i.type === 'page').length });
  input.onProgress?.('jira-issue-details');
  const t2 = Date.now();
  const det = await enrichIssues(jira, accountId, merged.items, { maxDetail: limits.issueDetails, maxLinks: limits.issueLinks });
  steps.push({ step: 'jira-issue-details', ms: Date.now() - t2, items: merged.items.filter((i) => i.facts.detailRead || i.facts.linksRead).length });
  return { ...merged, hidden: merged.hidden + hidden + det.hidden, warnings: [...merged.warnings, ...det.warnings], steps };
}

/** Short counts by type and role, for logs, the overview screen and agent answers. */
export function summarize(result: CollectorResult) {
  const byType: Record<string, number> = {};
  const byRole: Record<string, number> = {};
  let open = 0;
  for (const i of result.items) {
    byType[i.type] = (byType[i.type] ?? 0) + 1;
    for (const r of i.roles) byRole[r] = (byRole[r] ?? 0) + 1;
    if (i.open) open++;
  }
  return { total: result.items.length, open, byType, byRole, hidden: result.hidden, warnings: result.warnings };
}
