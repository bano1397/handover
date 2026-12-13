// Handover lifecycle: create -> background scan -> ready. Platform pieces are injected.
import { Mode } from '../domain/types';
import { Fetcher } from '../collectors/http';
import { Handover, Store } from '../store/store';
import { collectAll, summarize } from './collectAll';
import { analyze, TeamsLookup } from './analyze';
import { validAccountId } from '../access';

export interface StartInput {
  subjectAccountId: string;
  subjectName: string;
  mode: Mode;
  effectiveDate: string;
  returnDate?: string;
  actorAccountId: string;
}

export const FULL_SCAN_LIMITS = { issuesPerQuery: 1000, pagesPerQuery: 300, approvalCandidates: 300, versionsToRead: 10, issueDetails: 60, issueLinks: 120 };

export function validateStart(input: StartInput): string | undefined {
  if (!input.subjectAccountId) return 'Choose a person.';
  if (!validAccountId(input.subjectAccountId)) return 'That is not a valid account id.';
  if (!['exit', 'leave', 'role-change'].includes(input.mode)) return 'Mode must be exit, leave or role-change.';
  if (!/^\d{4}-\d{2}-\d{2}$/.test(input.effectiveDate ?? '')) return 'Effective date must be YYYY-MM-DD.';
  if (input.mode === 'leave') {
    if (!/^\d{4}-\d{2}-\d{2}$/.test(input.returnDate ?? '')) return 'Leave needs a return date (YYYY-MM-DD).';
    if (input.returnDate! <= input.effectiveDate) return 'Return date must be after the start date.';
  }
  return undefined;
}

export async function startHandover(store: Store, input: StartInput, enqueue: (id: string) => Promise<void>): Promise<Handover> {
  const problem = validateStart(input);
  if (problem) throw new Error(problem);
  const now = new Date().toISOString();
  const h: Handover = {
    id: store.newId(),
    subjectAccountId: input.subjectAccountId,
    subjectName: input.subjectName,
    mode: input.mode,
    effectiveDate: input.effectiveDate,
    returnDate: input.mode === 'leave' ? input.returnDate : undefined,
    status: 'scanning',
    createdBy: input.actorAccountId,
    createdAt: now,
    scan: { startedAt: now, step: 'queued' },
  };
  await store.saveHandover(h);
  await store.audit(h.id, input.actorAccountId, 'created', { subject: h.subjectName, mode: h.mode, effectiveDate: h.effectiveDate });
  await enqueue(h.id);
  return h;
}

export async function runScan(
  store: Store,
  handoverId: string,
  deps: { jira: Fetcher; confluence: Fetcher; siteUrl: string; actorAccountId: string; teams?: TeamsLookup },
): Promise<Handover> {
  const h = await store.getHandover(handoverId);
  if (!h) throw new Error(`Handover ${handoverId} not found`);
  // Progress writes are chained and awaited before the final write, so a late
  // "step" update can never overwrite the finished status.
  let progress: Promise<unknown> = Promise.resolve();
  const step = (name: string) => {
    progress = progress.then(() => store.updateHandover(handoverId, (x) => ({ ...x, scan: { ...x.scan!, step: name } }))).catch(() => undefined);
  };
  const stillOpen = async () => (await store.getHandover(handoverId))?.status !== 'closed';
  try {
    const result = await collectAll({
      accountId: h.subjectAccountId,
      siteUrl: deps.siteUrl,
      jira: deps.jira,
      confluence: deps.confluence,
      limits: FULL_SCAN_LIMITS,
      onProgress: step,
    });
    await progress;
    if (!(await stillOpen())) return (await store.getHandover(handoverId))!;
    const chunks = await store.saveSnapshot(handoverId, result.items);
    step('analysis');
    const analysis = await analyze({ subjectAccountId: h.subjectAccountId, items: result.items, jira: deps.jira, confluence: deps.confluence, teams: deps.teams });
    await progress;
    if (!(await stillOpen())) {
      await store.purgeData(handoverId);
      return (await store.getHandover(handoverId))!;
    }
    await store.saveAnalysis(handoverId, analysis);
    const summary = summarize(result);
    const done = await store.updateHandover(handoverId, (x) => ({
      ...x,
      status: 'ready',
      scan: {
        ...x.scan!,
        step: 'done',
        finishedAt: new Date().toISOString(),
        total: result.items.length,
        hidden: result.hidden,
        warnings: [...result.warnings, ...analysis.warnings],
        risks: analysis.risks.length,
        steps: result.steps,
      },
    }));
    await store.audit(handoverId, deps.actorAccountId, 'scanned', { items: summary.total, open: summary.open, hidden: summary.hidden, chunks, risks: analysis.risks.length });
    return done;
  } catch (e) {
    const message = e instanceof Error ? e.message : String(e);
    await store.updateHandover(handoverId, (x) => ({ ...x, status: 'failed', scan: { ...x.scan!, error: message } }));
    await store.audit(handoverId, deps.actorAccountId, 'scan-failed', { error: message });
    throw e;
  }
}

/** Re-runs the scan for a failed or stuck handover. */
export async function rescan(store: Store, id: string, actor: string, enqueue: (id: string) => Promise<void>) {
  const h = await store.getHandover(id);
  if (!h) throw new Error('Handover not found.');
  if (h.status === 'closed') throw new Error('This handover is closed.');
  const stuck = h.status === 'scanning' && Date.now() - Date.parse(h.scan?.startedAt ?? h.createdAt) > 20 * 60_000;
  if (h.status === 'scanning' && !stuck) throw new Error('The scan is still running.');
  const now = new Date().toISOString();
  await store.updateHandover(id, (x) => ({ ...x, status: 'scanning', scan: { startedAt: now, step: 'queued' } }));
  await store.audit(id, actor, 'rescan-requested', { previous: h.status });
  await enqueue(id);
}

/** Closes a handover and deletes its stored data, keeping only the record and audit log. */
export async function closeHandover(store: Store, id: string, actor: string) {
  const h = await store.getHandover(id);
  if (!h) throw new Error('Handover not found.');
  const stuck = h.status === 'scanning' && Date.now() - Date.parse(h.scan?.startedAt ?? h.createdAt) > 20 * 60_000;
  if (h.status === 'scanning' && !stuck) throw new Error('The scan is still running. Close the handover when it has finished.');
  await store.purgeData(id);
  await store.updateHandover(id, (x) => ({ ...x, status: 'closed' }));
  await store.audit(id, actor, 'closed', { dataDeleted: true });
}
