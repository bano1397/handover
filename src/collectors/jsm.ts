// JSM collector: service requests waiting on the person's approval.
// JQL has no approver field on this site (checked 4 Dec via jql/autocompletedata), so:
//   1. find open requests in approval-type statuses with the enhanced search,
//   2. read GET /rest/servicedeskapi/request/{key}/approval for each and keep those where
//      the person is an approver whose decision is still pending.

import { CollectorResult, emptyResult } from '../domain/types';
import { Fetcher, getJson, isHiddenStatus, q } from './http';
import { searchIssues } from './jira';

export const APPROVAL_STATUSES = ['Waiting for approval', 'Pending approval', 'Awaiting approval'];

export async function collectPendingApprovals(
  fetcher: Fetcher,
  accountId: string,
  opts: { siteUrl: string; maxCandidates?: number; now?: () => string; statuses?: string[] },
): Promise<CollectorResult> {
  const now = (opts.now ?? (() => new Date().toISOString()))();
  const result = emptyResult();
  const statuses = (opts.statuses ?? APPROVAL_STATUSES).map((s) => `"${s}"`).join(', ');
  let candidates: any[] = [];
  try {
    const found = await searchIssues(
      fetcher,
      `status in (${statuses}) AND statusCategory != Done ORDER BY updated DESC`,
      opts.maxCandidates ?? 200,
    );
    candidates = found.issues;
    if (found.capped) result.warnings.push('Only the most recent approval requests were checked.');
  } catch (e) {
    // JQL rejects status names that do not exist on a site; treat as "no approval workflow".
    if (e && (e as any).status === 400) return result;
    throw e;
  }
  for (const issue of candidates) {
    let approvals: any;
    try {
      approvals = await getJson(fetcher, `/rest/servicedeskapi/request/${q(issue.key)}/approval?limit=50`);
    } catch (e) {
      if (isHiddenStatus(e)) {
        result.hidden += 1;
        continue;
      }
      throw e;
    }
    for (const a of approvals.values ?? []) {
      if (a.finalDecision !== 'pending') continue;
      const mine = (a.approvers ?? []).find(
        (ap: any) => ap.approver?.accountId === accountId && ap.approverDecision === 'pending',
      );
      if (!mine) continue;
      result.items.push({
        ref: `approval:${issue.key}:${a.id}`,
        type: 'approval',
        id: String(a.id),
        key: issue.key,
        title: `${a.name ?? 'Approval'}: ${issue.fields?.summary ?? issue.key}`,
        url: `${opts.siteUrl}/browse/${issue.key}`,
        roles: ['approver'],
        open: true,
        status: issue.fields?.status?.name,
        area: issue.fields?.project?.key ?? 'unknown',
        facts: {
          otherApprovers: (a.approvers ?? [])
            .map((ap: any) => ap.approver?.accountId)
            .filter((id: string) => id && id !== accountId),
          // The JSM API only lets the approver themself answer, so this is a manual task.
          transferable: false,
        },
        fetchedAt: now,
      });
    }
  }
  return result;
}
