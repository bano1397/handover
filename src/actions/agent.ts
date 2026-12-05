// Rovo actions (also exposed as MCP tools). They return facts only; the agent prompt
// tells Rovo to use nothing else.
import { getJson, q } from '../collectors/http';
import { jiraAsUser, confluenceAsUser } from '../platform/forge';
import { collectAll, summarize } from '../scan/collectAll';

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

export async function getResponsibilities(payload: { accountId?: string; name?: string }) {
  let accountId = payload?.accountId;
  if (!accountId && payload?.name) {
    const found: any = await findPerson({ name: payload.name });
    if (found.matches?.length !== 1) return { error: 'Could not pick exactly one person.', matches: found.matches ?? [] };
    accountId = found.matches[0].accountId;
  }
  if (!accountId) return { error: 'Give a name or accountId.' };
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
import { startHandover as startHandoverService } from '../scan/service';

const store = new Store(forgeKV);
const scanQueue = new Queue({ key: 'scan-queue' });

export async function startHandoverAction(
  payload: { accountId: string; name?: string; mode?: string; effectiveDate?: string; returnDate?: string },
  context: any,
) {
  const actor = context?.principal?.accountId ?? context?.accountId;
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

export async function getHandoverStatus(payload: { handoverId?: string }) {
  const list = await store.listHandovers();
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
