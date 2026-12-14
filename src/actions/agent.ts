// Rovo actions (also exposed as MCP tools). They return facts only; the agent prompt
// tells Rovo to use nothing else.
import { getJson, q } from '../collectors/http';
import { jiraAsUser, confluenceAsUser } from '../platform/forge';
import { collectAll, summarize } from '../scan/collectAll';
import { isConfluenceContext, readMirror, syncMirror } from './mcpMirror';
import { jiraAdminCheck, validAccountId, visibleTo } from '../access';

/** Internal callers (the MCP copy) pass SYSTEM; everyone else only sees their own handovers. */
export const SYSTEM = { system: true } as const;
const actorOf = (context: any): string | undefined => context?.principal?.accountId ?? context?.accountId;

async function siteUrl(): Promise<string> {
  const info = await getJson(jiraAsUser, '/rest/api/3/serverInfo');
  return String(info.baseUrl).replace(/\/$/, '');
}

export async function findPerson(payload: { name?: string }) {
  const name = (payload?.name ?? '').trim();
  if (!name) return { error: 'Please give a name to search for.' };
  // /users/search includes deactivated users; /user/search only active ones. Use the latter for matching by name.
  const people = await getJson(jiraAsUser, `/rest/api/3/user/search?query=${q(name)}&maxResults=10`);
  const matches = (people ?? [])
    .filter((u: any) => u.accountType === 'atlassian')
    .map((u: any) => ({ accountId: u.accountId, displayName: u.displayName, active: u.active }));
  return { query: name, matches, note: matches.length > 1 ? 'More than one person matches. Ask the user which one.' : undefined };
}

export async function getResponsibilities(payload: { accountId?: string; name?: string }, context?: any) {
  let accountId = payload?.accountId;
  if (!accountId && payload?.name) {
    const found: any = await findPerson({ name: payload.name });
    if (found.matches?.length !== 1) return { error: 'Could not pick exactly one person.', matches: found.matches ?? [] };
    accountId = found.matches[0].accountId;
  }
  if (!accountId) return { error: 'Give a name or accountId.' };
  if (!validAccountId(accountId)) return { error: 'That is not a valid account id.' };
  // A finished handover for this person already holds the full scan: answer from it,
  // so the chat and the Handover app give the same numbers.
  const saved = await savedScanFor(accountId, context).catch(() => undefined);
  if (saved) return saved;
  const started = Date.now();
  // Live scan limits keep a chat answer inside the 55 second action limit.
  // The full scan in the Handover app runs as an async job with higher limits.
  const result = await collectAll({
    accountId,
    siteUrl: await siteUrl(),
    jira: jiraAsUser,
    confluence: confluenceAsUser,
    limits: { issuesPerQuery: 50, pagesPerQuery: 25, approvalCandidates: 30, versionsToRead: 5 },
  });
  const summary = summarize(result);
  console.log('SCAN', JSON.stringify({ accountId, ms: Date.now() - started, steps: result.steps, summary }));
  return {
    accountId,
    summary,
    note: 'Live preview with limits. Every item below was read from Jira or Confluence just now.',
    items: result.items.slice(0, 60).map((i) => ({
      ref: i.ref,
      title: i.title,
      url: i.url,
      roles: i.roles,
      open: i.open,
      status: i.status,
      priority: i.priority,
      area: i.area,
    })),
  };
}

// ---- Handover lifecycle actions -------------------------------------------------
import { Queue } from '@forge/events';
import { forgeKV } from '../platform/kvs';
import { Store } from '../store/store';
import { withoutChosenLeads } from '../engine/plan';
import { startHandover as startHandoverService } from '../scan/service';

const store = new Store(forgeKV);

async function handoversFor(context: any) {
  const list = await store.listHandovers();
  return context === SYSTEM ? list : visibleTo(list, actorOf(context), jiraAdminCheck(jiraAsUser));
}
/** The newest finished handover for this person that the caller may see, as a responsibilities answer. */
export async function savedScanFor(accountId: string, context: any) {
  if (!context) return undefined;
  const h = (await handoversFor(context)).find((x) => x.status === 'ready' && x.subjectAccountId === accountId);
  if (!h) return undefined;
  const items = await store.getSnapshot(h.id);
  return {
    accountId,
    handoverId: h.id,
    summary: summarize({ items, hidden: 0, warnings: [] } as any),
    note: `Full scan from the finished handover for ${h.subjectName}, the same numbers the Handover app shows. Every item was read from Jira or Confluence during that scan.`,
    items: items.slice(0, 60).map((i) => ({ ref: i.ref, title: i.title, url: i.url, roles: i.roles, open: i.open, status: i.status, priority: i.priority, area: i.area })),
  };
}
const scanQueue = new Queue({ key: 'scan-queue' });

export async function startHandoverAction(
  payload: { accountId: string; name?: string; mode?: string; effectiveDate?: string; returnDate?: string },
  context: any,
) {
  const actor = actorOf(context);
  if (!actor) return { error: 'Could not tell who is asking.' };
  try {
    const h = await startHandoverService(
      store,
      {
        subjectAccountId: payload.accountId,
        subjectName: payload.name ?? payload.accountId,
        mode: (payload.mode ?? 'exit') as any,
        effectiveDate: payload.effectiveDate ?? new Date().toISOString().slice(0, 10),
        returnDate: payload.returnDate,
        actorAccountId: actor,
      },
      async (id) => {
        const r = await scanQueue.push({ body: { handoverId: id, actorAccountId: actor } });
        console.log('QUEUED', JSON.stringify({ id, r }));
      },
    );
    return { handoverId: h.id, status: h.status, note: 'The full scan is running in the background. Ask for the status in a minute.' };
  } catch (e) {
    console.error('START failed', e instanceof Error ? `${e.name}: ${e.message}` : String(e), JSON.stringify(e, Object.getOwnPropertyNames(e as object)).slice(0, 1500));
    return { error: e instanceof Error ? e.message : String(e) };
  }
}

export async function getHandoverStatus(payload: { handoverId?: string }, context?: any) {
  if (isConfluenceContext(context)) return readMirror('status', payload?.handoverId, actorOf(context));
  const list = await handoversFor(context);
  const h = payload?.handoverId ? list.find((x) => x.id === payload.handoverId) : list[0];
  if (!h) return { error: 'No handover found.' };
  return {
    handoverId: h.id,
    subject: h.subjectName,
    mode: h.mode,
    effectiveDate: h.effectiveDate,
    returnDate: h.returnDate,
    status: h.status,
    scan: h.scan,
  };
}

async function readyHandover(handoverId: string | undefined, context: any) {
  const list = await handoversFor(context);
  const h = handoverId ? list.find((x) => x.id === handoverId) : list.find((x) => x.status === 'ready');
  if (!h) return { error: handoverId ? 'No handover with that id.' : 'No finished handover yet.' };
  if (h.status !== 'ready') return { error: `This handover is ${h.status}; results are not ready yet.`, handoverId: h.id };
  const a = await store.getAnalysis(h.id);
  if (!a) return { error: 'This handover was scanned before risk analysis existed. Start a new handover to get risks.', handoverId: h.id };
  const items = await store.getSnapshot(h.id);
  const byRef = new Map(items.map((i) => [i.ref, i]));
  const cite = (refs: string[]) => refs.map((r) => ({ ref: r, title: byRef.get(r)?.title ?? r, url: byRef.get(r)?.url }));
  return { h, a, cite };
}

export async function findKnowledgeGaps(payload: { handoverId?: string }, context?: any) {
  if (isConfluenceContext(context)) return readMirror('gaps', payload?.handoverId, actorOf(context));
  const r = await readyHandover(payload?.handoverId, context);
  if ('error' in r) return r;
  const { h, cite } = r;
  const a = { ...r.a, risks: withoutChosenLeads(r.a.risks, await store.getSnapshot(h.id), await store.getChoices(h.id)) };
  const counts = { high: 0, medium: 0, low: 0 } as Record<string, number>;
  for (const x of a.risks) counts[x.severity]++;
  return {
    handoverId: h.id,
    subject: h.subjectName,
    counts,
    rules: a.rules,
    note: 'Risks are inferred by fixed rules from the scanned facts. Showing the first 40, highest severity first.',
    risks: a.risks.slice(0, 40).map((x) => ({ rule: x.rule, name: x.name, severity: x.severity, why: x.explanation, evidence: cite(x.itemRefs) })),
  };
}

export async function recommendSuccessors(payload: { handoverId?: string }, context?: any) {
  if (isConfluenceContext(context)) return readMirror('successors', payload?.handoverId, actorOf(context));
  const r = await readyHandover(payload?.handoverId, context);
  if ('error' in r) return r;
  const { h, a, cite } = r;
  return {
    handoverId: h.id,
    subject: h.subjectName,
    teamData: a.teamSource,
    warnings: a.warnings,
    note: 'Scores use the fixed formula 3 x shared items (max 10) + 2 x recent activity (max 5) + 2 x same team + 1 x fit - 3 x overload. These are suggestions; the manager decides.',
    areas: a.successors.map((s) => ({
      area: s.area,
      kind: s.kind,
      candidates: s.candidates.map((c) => ({
        name: c.name,
        accountId: c.accountId,
        score: c.score,
        breakdown: c.breakdown.map((b) => ({ label: b.label, points: b.points, detail: b.detail, evidence: cite(b.itemRefs.slice(0, 5)) })),
      })),
    })),
  };
}

// ---- Plan and change queue (writes need confirmation in Rovo; execution only in the app) ----
import { chooseSuccessor, refreshProposals, writePlanPage } from '../scan/changes';
import { confluenceWriteAsUser } from '../platform/forge';

async function latestReadyId(handoverId: string | undefined, context: any) {
  const list = await handoversFor(context);
  const h = handoverId ? list.find((x) => x.id === handoverId) : list.find((x) => x.status === 'ready');
  if (!h) throw new Error(handoverId ? 'No handover with that id.' : 'No finished handover yet.');
  return h.id;
}

export async function proposeChangesAction(payload: { handoverId?: string; area?: string; successorAccountId: string; successorName: string }, context: any) {
  try {
    const id = await latestReadyId(payload?.handoverId, context);
    const actor = actorOf(context)!;
    // The successor must be a real, active person: never trust an id the model made up.
    if (!validAccountId(payload.successorAccountId)) return { error: 'That is not a valid account id.' };
    const user = await getJson(jiraAsUser, `/rest/api/3/user?accountId=${q(payload.successorAccountId)}`).catch(() => undefined);
    if (!user?.active || user.accountType !== 'atlassian') return { error: 'No active person with that account id. Use find-person first.' };
    payload = { ...payload, successorName: user.displayName ?? payload.successorName };
    const changes = await chooseSuccessor(store, id, payload.area?.trim() || '*', { accountId: payload.successorAccountId, name: payload.successorName }, actor);
    const auto = changes.filter((c) => c.kind !== 'manual' && c.status === 'proposed');
    await mirrorForMcp(id);
    return {
      handoverId: id,
      queued: auto.length,
      manualTasks: changes.filter((c) => c.kind === 'manual').length,
      note: 'Changes are only queued. Nothing has changed in Jira. The manager approves and applies them on the Handover page in Jira (Apps > Handover).',
      sample: auto.slice(0, 10).map((c) => ({ title: c.title, url: c.url, change: c.kind, to: c.to?.name })),
    };
  } catch (e) {
    return { error: e instanceof Error ? e.message : String(e) };
  }
}

export async function draftTransitionPlan(payload: { handoverId?: string; spaceKey: string; aiSummary?: string }, context: any) {
  try {
    const id = await latestReadyId(payload?.handoverId, context);
    const actor = actorOf(context)!;
    const r = await writePlanPage(store, id, {
      confluenceRead: confluenceAsUser, confluenceWrite: confluenceWriteAsUser, siteUrl: await siteUrl(), actor,
      spaceKey: payload.spaceKey.trim(), aiSummary: payload.aiSummary,
    });
    await mirrorForMcp(id);
    return { handoverId: id, ...r, note: r.version > 1 ? 'The existing plan page was updated.' : 'The plan page was created.' };
  } catch (e) {
    return { error: e instanceof Error ? e.message : String(e) };
  }
}

export async function getTransitionPlan(payload: { handoverId?: string }, context?: any) {
  if (isConfluenceContext(context)) return readMirror('plan', payload?.handoverId, actorOf(context));
  try {
    const id = await latestReadyId(payload?.handoverId, context);
    const h = await store.getHandover(id);
    const changes = await refreshProposals(store, id);
    const count = (k: string) => changes.filter((c) => c.status === k).length;
    return {
      handoverId: id,
      subject: h?.subjectName,
      planPage: h?.planPage ?? null,
      choices: await store.getChoices(id),
      changes: { proposed: count('proposed'), approved: count('approved'), rejected: count('rejected'), executed: count('executed'), failed: count('failed'), manual: count('manual') },
      failures: changes.filter((c) => c.status === 'failed').slice(0, 10).map((c) => ({ title: c.title, url: c.url, reason: c.result })),
    };
  } catch (e) {
    return { error: e instanceof Error ? e.message : String(e) };
  }
}

/** Jira side: refresh the copy that external MCP clients read (see mcpMirror.ts). */
export async function mirrorForMcp(handoverId?: string) {
  await syncMirror(
    {
      listHandovers: () => store.listHandovers() as any,
      status: (id) => getHandoverStatus({ handoverId: id }, SYSTEM),
      gaps: (id) => findKnowledgeGaps({ handoverId: id }, SYSTEM),
      successors: (id) => recommendSuccessors({ handoverId: id }, SYSTEM),
      plan: (id) => getTransitionPlan({ handoverId: id }, SYSTEM),
    },
    handoverId,
  );
}
