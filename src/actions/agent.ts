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
