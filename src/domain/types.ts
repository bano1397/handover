// Core data model for Handover. Every Item is a fact read from an Atlassian API.

export type Mode = 'exit' | 'leave' | 'role-change';

export type Role =
  | 'assignee'
  | 'reporter'
  | 'watcher'
  | 'project-lead'
  | 'component-lead'
  | 'filter-owner'
  | 'dashboard-owner'
  | 'approver'
  | 'page-owner'
  | 'page-creator'
  | 'page-contributor'
  | 'page-last-editor';

export type ItemType = 'issue' | 'project' | 'component' | 'filter' | 'dashboard' | 'approval' | 'page';

export interface Item {
  /** Stable reference used everywhere else, e.g. "issue:PLAT-12" or "page:123456". */
  ref: string;
  type: ItemType;
  id: string;
  key?: string;
  title: string;
  url: string;
  roles: Role[];
  open: boolean;
  priority?: string;
  status?: string;
  /** Grouping used for successor recommendations: project key, or Confluence space key. */
  area: string;
  /** Extra facts collected for risk rules (link targets, other people involved). */
  facts: Record<string, unknown>;
  fetchedAt: string;
}

export interface Person {
  accountId: string;
  displayName: string;
  active: boolean;
}

export interface CollectorResult {
  items: Item[];
  /** Requests that failed with 403/404, so screens can say "N items not visible to you". */
  hidden: number;
  /** Non-fatal problems worth logging, e.g. a paging cap hit. */
  warnings: string[];
}

export const emptyResult = (): CollectorResult => ({ items: [], hidden: 0, warnings: [] });

/** Merge results, combining roles when the same item is found by several queries. */
export function mergeResults(...results: CollectorResult[]): CollectorResult {
  const byRef = new Map<string, Item>();
  let hidden = 0;
  const warnings: string[] = [];
  for (const r of results) {
    hidden += r.hidden;
    warnings.push(...r.warnings);
    for (const item of r.items) {
      const existing = byRef.get(item.ref);
      if (!existing) {
        byRef.set(item.ref, { ...item, roles: [...item.roles], facts: { ...item.facts } });
      } else {
        for (const role of item.roles) if (!existing.roles.includes(role)) existing.roles.push(role);
        existing.facts = { ...existing.facts, ...item.facts };
      }
    }
  }
  return { items: [...byRef.values()], hidden, warnings };
}
