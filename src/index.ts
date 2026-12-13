// Forge entry points: UI resolver and the background scan consumer.
import Resolver from '@forge/resolver';
import { Queue } from '@forge/events';
import { getJson } from './collectors/http';
import { confluenceAsAccount, confluenceAsUser, confluenceWriteAsUser, jiraAsAccount, jiraAsUser, jiraWriteAsUser, teamsLookup } from './platform/forge';
import { withoutChosenLeads } from './engine/plan';
import { chooseSuccessor, decideChanges, executeApproved, proposeHandBackChanges, refreshProposals, writePlanPage } from './scan/changes';
import { forgeKV } from './platform/kvs';
import { Store } from './store/store';
import { closeHandover, rescan, runScan, startHandover } from './scan/service';
import { summarize } from './scan/collectAll';
import { mirrorForMcp } from './actions/agent';
import { assertAccess, jiraAdminCheck, visibleTo } from './access';

/** Keeps the copy read by external MCP clients up to date after a change. */
async function mirrored<T>(result: T, id?: string): Promise<T> {
  await mirrorForMcp(id);
  return result;
}

const store = new Store(forgeKV);
const scanQueue = new Queue({ key: 'scan-queue' });

async function siteUrl(jira = jiraAsUser): Promise<string> {
  const info = await getJson(jira, '/rest/api/3/serverInfo');
  return String(info.baseUrl).replace(/\/$/, '');
}

const resolver = new Resolver();

/** Only the manager who started a handover (or a Jira admin) may read or act on it. */
async function guard(id: unknown, context: any) {
  const h = await store.getHandover(String(id ?? ''));
  return assertAccess(h, context?.accountId, jiraAdminCheck(jiraAsUser));
}

resolver.define('listHandovers', async ({ context }) =>
  mirrored(await visibleTo(await store.listHandovers(), context.accountId, jiraAdminCheck(jiraAsUser))));

resolver.define('startHandover', async ({ payload, context }) => {
  const h = await startHandover(
    store,
    { ...(payload as any), actorAccountId: context.accountId },
    async (id) => {
      await scanQueue.push({ body: { handoverId: id, actorAccountId: context.accountId } });
    },
  );
  return mirrored(h);
});

resolver.define('getHandover', async ({ payload, context }) => {
  const id = (payload as any).id as string;
  const h = await guard(id, context).catch(() => undefined);
  if (!h) return { error: 'not found' };
  const items = h.status === 'ready' ? await store.getSnapshot(id) : [];
  const raw = h.status === 'ready' ? await store.getAnalysis(id) : undefined;
  const choices = await store.getChoices(id);
  const analysis = raw && { ...raw, risks: withoutChosenLeads(raw.risks, items, choices) };
  return { handover: h, analysis, choices, items, summary: summarize({ items, hidden: h.scan?.hidden ?? 0, warnings: h.scan?.warnings ?? [] }) };
});

resolver.define('getChanges', async ({ payload, context }) => {
  const id = (payload as any).id as string;
  await guard(id, context);
  return { changes: await store.getChanges(id), choices: await store.getChoices(id) };
});
resolver.define('refreshChanges', async ({ payload, context }) => {
  await guard((payload as any).id, context);
  return refreshProposals(store, (payload as any).id);
});
resolver.define('chooseSuccessor', async ({ payload, context }) => {
  const p = payload as any;
  await guard(p.id, context);
  return mirrored(await chooseSuccessor(store, p.id, p.area, p.choice ?? null, context.accountId), p.id);
});
resolver.define('decideChanges', async ({ payload, context }) => {
  const p = payload as any;
  await guard(p.id, context);
  return mirrored(await decideChanges(store, p.id, p.ids === 'all' ? 'all' : p.ids, p.decision, context.accountId), p.id);
});
// The UI calls this repeatedly: each call applies a small batch so it stays inside the resolver time limit.
resolver.define('executeApproved', async ({ payload, context }) => {
  await guard((payload as any).id, context);
  const r = await executeApproved(store, (payload as any).id, jiraWriteAsUser, context.accountId, 5, { comment: (payload as any).comment === true });
  if (!r.remaining) await mirrorForMcp((payload as any).id);
  return { executed: r.executed, failed: r.failed, remaining: r.remaining };
});
resolver.define('searchPeople', async ({ payload }) => {
  const query = String((payload as any).query ?? '').trim();
  if (query.length < 2) return [];
  const people = await getJson(jiraAsUser, `/rest/api/3/user/search?query=${encodeURIComponent(query)}&maxResults=10`);
  return (people ?? []).filter((u: any) => u.accountType === 'atlassian' && u.active).map((u: any) => ({ accountId: u.accountId, displayName: u.displayName, avatar: u.avatarUrls?.['24x24'] }));
});
resolver.define('proposeHandBack', async ({ payload, context }) =>
  (await guard((payload as any).id, context)) &&
  mirrored(await proposeHandBackChanges(store, (payload as any).id, context.accountId), (payload as any).id));
resolver.define('writePlanPage', async ({ payload, context }) => {
  const p = payload as any;
  await guard(p.id, context);
  return mirrored(await writePlanPage(store, p.id, { confluenceRead: confluenceAsUser, confluenceWrite: confluenceWriteAsUser, siteUrl: await siteUrl(), actor: context.accountId, spaceKey: p.spaceKey }), p.id);
});

resolver.define('rescan', async ({ payload, context }) =>
  (await guard((payload as any).id, context)) &&
  mirrored(
    await rescan(store, (payload as any).id, context.accountId, async (id) => {
      await scanQueue.push({ body: { handoverId: id, actorAccountId: context.accountId } });
    }),
  ));
resolver.define('closeHandover', async ({ payload, context }) => (await guard((payload as any).id, context)) && mirrored(await closeHandover(store, (payload as any).id, context.accountId)));

resolver.define('getAudit', async ({ payload, context }) => {
  await guard((payload as any).id, context);
  return store.getAudit((payload as any).id);
});

export const handler = resolver.getDefinitions();

/** Async consumer: runs the full scan as the user who started it. */
export async function scanConsumer(event: any) {
  const { handoverId, actorAccountId } = event.body ?? event.payload ?? {};
  // No live user session in a queue job: act as the manager who started the handover,
  // so the scan still only sees what that manager is allowed to see.
  const jira = jiraAsAccount(actorAccountId);
  const confluence = confluenceAsAccount(actorAccountId);
  await runScan(store, handoverId, { jira, confluence, siteUrl: await siteUrl(jira), actorAccountId, teams: teamsLookup(actorAccountId) });
  await mirrorForMcp(handoverId);
}
