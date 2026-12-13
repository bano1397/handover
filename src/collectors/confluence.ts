// Confluence collector: pages the person owns, created, or contributed to.
//   GET /wiki/rest/api/content/search?cql=...   (CQL user fields: owner, creator, contributor)
//   GET /wiki/api/v2/pages/{id}                 (ownerId, authorId, version.authorId)
//   GET /wiki/api/v2/pages/{id}/versions        (who edited recently, for risk rule R1)
// Note: user fields are NOT supported by /wiki/rest/api/search, only by content/search.

import { CollectorResult, Item, Role, emptyResult, mergeResults } from '../domain/types';
import { Fetcher, getJson, isHiddenStatus, q } from './http';

export interface ConfluenceOptions {
  siteUrl: string;
  maxPagesPerQuery?: number;
  versionsToRead?: number;
  now?: () => string;
}

async function cqlPages(fetcher: Fetcher, cql: string, cap: number): Promise<any[]> {
  const out: any[] = [];
  let path: string | undefined =
    `/wiki/rest/api/content/search?cql=${q(cql)}&limit=${Math.min(50, cap)}&expand=space,version`;
  while (path && out.length < cap) {
    const res: any = await getJson(fetcher, path);
    out.push(...(res.results ?? []));
    const next: string | undefined = res._links?.next;
    // _links.next is relative to the /wiki base, e.g. "/rest/api/content/search?...&cursor=..."
    path = next ? (next.startsWith('/wiki') ? next : `/wiki${next}`) : undefined;
  }
  return out.slice(0, cap);
}

export async function collectPages(
  fetcher: Fetcher,
  accountId: string,
  opts: ConfluenceOptions,
): Promise<CollectorResult> {
  if (!/^[A-Za-z0-9:\-]{1,128}$/.test(accountId)) throw new Error('Invalid account id.');
  const cap = opts.maxPagesPerQuery ?? 200;
  const now = (opts.now ?? (() => new Date().toISOString()))();
  const queries: Array<{ role: Role; cql: string }> = [
    { role: 'page-owner', cql: `owner = "${accountId}" and type = page` },
    { role: 'page-creator', cql: `creator = "${accountId}" and type = page` },
    { role: 'page-contributor', cql: `contributor = "${accountId}" and type = page` },
  ];
  const results: CollectorResult[] = [];
  for (const { role, cql } of queries) {
    const r = emptyResult();
    try {
      const pages = await cqlPages(fetcher, cql, cap);
      if (pages.length >= cap) r.warnings.push(`Only the first ${cap} pages were read for role "${role}".`);
      r.items = pages.map(
        (p): Item => ({
          ref: `page:${p.id}`,
          type: 'page',
          id: String(p.id),
          title: p.title,
          url: `${opts.siteUrl}/wiki${p._links?.webui ?? `/pages/${p.id}`}`,
          roles: [role],
          open: p.status === undefined || p.status === 'current',
          area: p.space?.key ?? 'unknown',
          facts: { spaceName: p.space?.name, lastUpdated: p.version?.when },
          fetchedAt: now,
        }),
      );
    } catch (e) {
      if (isHiddenStatus(e)) r.hidden += 1;
      else throw e;
    }
    results.push(r);
  }
  return mergeResults(...results);
}

/**
 * Add page details used by risk rules: current owner and last editor (v2 page API),
 * and the authors of the most recent versions. Mutates and returns the items.
 */
export async function enrichPages(
  fetcher: Fetcher,
  accountId: string,
  items: Item[],
  opts: ConfluenceOptions,
): Promise<{ hidden: number }> {
  const n = opts.versionsToRead ?? 10;
  let hidden = 0;
  for (const item of items) {
    if (item.type !== 'page') continue;
    try {
      const page = await getJson(fetcher, `/wiki/api/v2/pages/${q(item.id)}`);
      const versions = await getJson(fetcher, `/wiki/api/v2/pages/${q(item.id)}/versions?limit=${n}&sort=-modified-date`);
      const authors: string[] = (versions.results ?? []).map((v: any) => v.authorId).filter(Boolean);
      item.facts = {
        ...item.facts,
        ownerId: page.ownerId,
        creatorId: page.authorId,
        lastEditorId: page.version?.authorId,
        recentEditorIds: authors,
        versionCount: page.version?.number,
      };
      if (page.version?.authorId === accountId && !item.roles.includes('page-last-editor')) {
        item.roles.push('page-last-editor');
      }
    } catch (e) {
      if (isHiddenStatus(e)) hidden += 1;
      else throw e;
    }
  }
  return { hidden };
}
