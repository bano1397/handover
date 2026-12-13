// Who may see and act on a handover: the manager who started it, or a Jira admin.
// Without this, any user who can open the app could read a snapshot collected with the
// manager's permissions, or approve and close someone else's handover.
import { Fetcher, getJson } from './collectors/http';

export type AdminCheck = () => Promise<boolean>;

/** Jira admin check for the live user (ADMINISTER global permission). Fails closed. */
export function jiraAdminCheck(jira: Fetcher): AdminCheck {
  let cached: Promise<boolean> | undefined;
  return () =>
    (cached ??= getJson(jira, '/rest/api/3/mypermissions?permissions=ADMINISTER')
      .then((r) => r?.permissions?.ADMINISTER?.havePermission === true)
      .catch(() => false));
}

export async function canAccess(h: { createdBy: string } | undefined, actor: string | undefined, isAdmin: AdminCheck) {
  if (!h || !actor) return false;
  return h.createdBy === actor || (await isAdmin());
}

/** Throws the same "not found" for missing and forbidden, so ids cannot be probed. */
export async function assertAccess<H extends { createdBy: string }>(h: H | undefined, actor: string | undefined, isAdmin: AdminCheck): Promise<H> {
  if (!(await canAccess(h, actor, isAdmin))) throw new Error('Handover not found.');
  return h!;
}

export async function visibleTo<H extends { createdBy: string }>(list: H[], actor: string | undefined, isAdmin: AdminCheck): Promise<H[]> {
  if (!actor) return [];
  if (await isAdmin()) return list;
  return list.filter((h) => h.createdBy === actor);
}

/** Atlassian account ids: letters, digits, colon and dash. Anything else is rejected before it reaches JQL/CQL. */
export const ACCOUNT_ID = /^[A-Za-z0-9:\-]{1,128}$/;
export function validAccountId(id: unknown): id is string {
  return typeof id === 'string' && ACCOUNT_ID.test(id);
}
