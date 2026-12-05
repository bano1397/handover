// Forge entry points: UI resolver and the background scan consumer.
import Resolver from '@forge/resolver';
import { Queue } from '@forge/events';
import { getJson } from './collectors/http';
import { confluenceAsAccount, confluenceAsUser, confluenceWriteAsUser, jiraAsAccount, jiraAsUser, jiraWriteAsUser, teamsLookup } from './platform/forge';
import { chooseSuccessor, decideChanges, executeApproved, proposeHandBackChanges, refreshProposals, writePlanPage } from './scan/changes';
import { forgeKV } from './platform/kvs';
import { Store } from './store/store';
import { runScan, startHandover } from './scan/service';
import { summarize } from './scan/collectAll';

const store = new Store(forgeKV);
const scanQueue = new Queue({ key: 'scan-queue' });

async function siteUrl(jira = jiraAsUser): Promise<string> {
  const info = await getJson(jira, '/rest/api/3/serverInfo');
  return String(info.baseUrl).replace(/\/$/, '');
}

const resolver = new Resolver();

resolver.define('listHandovers', async () => store.listHandovers());

resolver.define('startHandover', async ({ payload, context }) => {
  const h = await startHandover(
    store,
    { ...(payload as any), actorAccountId: context.accountId },
    async (id) => {
      await scanQueue.push({ body: { handoverId: id, actorAccountId: context.accountId } });
    },
  );
  return h;
});

resolver.define('getHandover', async ({ payload }) => {
  const id = (payload as any).id as string;
  const h = await store.getHandover(id);
  if (!h) return { error: 'not found' };
  const items = h.status === 'ready' ? await store.getSnapshot(id) : [];
  const analysis = h.status === 'ready' ? await store.getAnalysis(id) : undefined;
  return { handover: h, analysis, items, summary: summarize({ items, hidden: h.scan?.hidden ?? 0, warnings: h.scan?.warnings ?? [] }) };
});

resolver.define('getChanges', async ({ payload }) => {
  const id = (payload as any).id as string;
  return { changes: await store.getChanges(id), choices: await store.getChoices(id) };
});
resolver.define('refreshChanges', async ({ payload }) => refreshProposals(store, (payload as any).id));
resolver.define('chooseSuccessor', async ({ payload, context }) => {
  const p = payload as any;
  return chooseSuccessor(store, p.id, p.area, p.choice ?? null, context.accountId);
});
resolver.define('decideChanges', async ({ payload, context }) => {
  const p = payload as any;
  return decideChanges(store, p.id, p.ids === 'all' ? 'all' : p.ids, p.decision, context.accountId);
});
resolver.define('executeApproved', async ({ payload, context }) => executeApproved(store, (payload as any).id, jiraWriteAsUser, context.accountId));
resolver.define('proposeHandBack', async ({ payload, context }) => proposeHandBackChanges(store, (payload as any).id, context.accountId));
resolver.define('writePlanPage', async ({ payload, context }) => {
  const p = payload as any;
  return writePlanPage(store, p.id, { confluenceRead: confluenceAsUser, confluenceWrite: confluenceWriteAsUser, siteUrl: await siteUrl(), actor: context.accountId, spaceKey: p.spaceKey });
});

resolver.define('getAudit', async ({ payload }) => store.getAudit((payload as any).id));

export const handler = resolver.getDefinitions();

/** Async consumer: runs the full scan as the user who started it. */
export async function scanConsumer(event: any) {
  const { handoverId, actorAccountId } = event.body ?? event.payload ?? {};
  // No live user session in a queue job: act as the manager who started the handover,
  // so the scan still only sees what that manager is allowed to see.
  const jira = jiraAsAccount(actorAccountId);
  const confluence = confluenceAsAccount(actorAccountId);
  await runScan(store, handoverId, { jira, confluence, siteUrl: await siteUrl(jira), actorAccountId, teams: teamsLookup(actorAccountId) });
}
