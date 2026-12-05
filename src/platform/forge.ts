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
