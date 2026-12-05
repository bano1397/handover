// Adapters from Forge's product APIs to our Fetcher type. Reads run as the current user,
// so a manager only ever sees what Jira and Confluence already let them see.
import api, { assumeTrustedRoute } from '@forge/api';
import { Fetcher } from '../collectors/http';

// Paths are built by our collectors with every user value passed through encodeURIComponent.
export const jiraAsUser: Fetcher = (path) => api.asUser().requestJira(assumeTrustedRoute(path)) as any;
export const confluenceAsUser: Fetcher = (path) => api.asUser().requestConfluence(assumeTrustedRoute(path)) as any;

/** The site base URL, e.g. https://one-atlas-jwuz.atlassian.net, from the Forge context. */
export function siteUrlFrom(context: any): string {
  const url: string | undefined = context?.siteUrl ?? context?.extension?.siteUrl;
  if (url) return url.replace(/\/$/, '');
  const host = context?.localBaseUrl ?? '';
  return host.replace(/\/$/, '');
}

/** Fetchers that act as a named user, for background jobs where no live user session exists. */
export const jiraAsAccount = (accountId: string): Fetcher => (path) =>
  api.asUser(accountId).requestJira(assumeTrustedRoute(path)) as any;
export const confluenceAsAccount = (accountId: string): Fetcher => (path) =>
  api.asUser(accountId).requestConfluence(assumeTrustedRoute(path)) as any;

/**
 * Team ids per account from Teamwork Graph (atlassianUserInTeams). Returns null when the
 * graph is unavailable or the query shape is rejected, so scoring falls back to REST only.
 */
export function teamsLookup(actorAccountId: string) {
  return async (accountIds: string[]): Promise<Record<string, string[]> | null> => {
    const out: Record<string, string[]> = {};
    const gql = `query handover_teams($u: ID!) { atlassianUserInTeams(userId: $u, first: 25) { edges { node { __typename ... on AtlassianTeam { id } } } } }`;
    for (const id of accountIds) {
      const res = await api.asUser(actorAccountId).requestTeamworkGraph(gql, { u: `ari:cloud:identity::user/${id}` }, 'handover_teams');
      const body: any = await res.json().catch(() => ({}));
      if (!res.ok || body.errors?.length) {
        console.warn('TWG teams unavailable', res.status, JSON.stringify(body.errors ?? body).slice(0, 400));
        return null;
      }
      out[id] = (body.data?.atlassianUserInTeams?.edges ?? []).map((e: any) => e?.node?.id).filter(Boolean);
    }
    return out;
  };
}

/** Writers for approved changes. Always the live user, never impersonation. */
const jsonInit = (method: string, body: unknown) => ({
  method,
  headers: { Accept: 'application/json', 'Content-Type': 'application/json' },
  body: JSON.stringify(body),
});
export const jiraWriteAsUser = (method: 'PUT' | 'POST', path: string, body: unknown) =>
  api.asUser().requestJira(assumeTrustedRoute(path), jsonInit(method, body)) as any;
export const confluenceWriteAsUser = (method: 'PUT' | 'POST', path: string, body: unknown) =>
  api.asUser().requestConfluence(assumeTrustedRoute(path), jsonInit(method, body)) as any;
