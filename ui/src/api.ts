// Typed wrappers around the Forge resolver. Shapes mirror src/ on the backend.
import { invoke as bridgeInvoke } from '@forge/bridge';

// Without metadata the bridge returns the plain resolver result, so a typed cast is safe.
const invoke = <T>(key: string, payload?: Record<string, unknown>) => bridgeInvoke(key, payload) as unknown as Promise<T>;

export type Mode = 'exit' | 'leave' | 'role-change';
export interface Person { accountId: string; displayName: string; avatar?: string }
export interface Item {
  ref: string; type: string; key?: string; title: string; url: string; roles: string[];
  open: boolean; priority?: string; status?: string; area: string;
}
export interface Handover {
  id: string; subjectAccountId: string; subjectName: string; mode: Mode; effectiveDate: string; returnDate?: string;
  status: 'draft' | 'scanning' | 'ready' | 'failed' | 'closed'; createdAt: string;
  planPage?: { id: string; url: string; spaceKey: string; version: number; writtenAt: string };
  scan?: { startedAt: string; finishedAt?: string; step?: string; total?: number; hidden?: number; warnings?: string[]; risks?: number; error?: string };
}
export interface Risk { id: string; rule: string; name: string; severity: 'high' | 'medium' | 'low'; itemRefs: string[]; explanation: string; why?: string }
export interface RuleStatus { rule: string; name: string; evaluated: boolean; note?: string }
export interface Line { label: string; points: number; itemRefs: string[]; detail?: string }
export interface Candidate { area: string; accountId: string; name: string; score: number; breakdown: Line[]; openAssigned: number; source: string }
export interface Analysis {
  risks: Risk[]; rules: RuleStatus[]; teamSource: 'twg' | 'none'; warnings: string[];
  successors: Array<{ area: string; kind: 'project' | 'space'; candidates: Candidate[] }>;
}
export type Choices = Record<string, { accountId: string; name: string }>;
export interface Change {
  id: string; kind: 'reassign' | 'filterOwner' | 'manual'; itemRef: string; title: string; url: string; area: string;
  to?: { accountId: string; name: string }; task?: string; result?: string; handBack?: boolean;
  status: 'proposed' | 'approved' | 'rejected' | 'executing' | 'executed' | 'failed' | 'manual';
}
export interface Summary { total: number; open: number; byType: Record<string, number>; byRole: Record<string, number>; hidden: number; warnings: string[] }
export interface Detail { handover: Handover; analysis?: Analysis; choices: Choices; items: Item[]; summary: Summary; error?: string }
export interface AuditEntry { ts: string; actorAccountId: string; event: string; details?: Record<string, unknown> }

export const api = {
  list: () => invoke<Handover[]>('listHandovers'),
  start: (p: { subjectAccountId: string; subjectName: string; mode: Mode; effectiveDate: string; returnDate?: string }) => invoke<Handover>('startHandover', p),
  get: (id: string) => invoke<Detail>('getHandover', { id }),
  audit: (id: string) => invoke<AuditEntry[]>('getAudit', { id }),
  changes: (id: string) => invoke<{ changes: Change[]; choices: Choices }>('getChanges', { id }),
  refresh: (id: string) => invoke<Change[]>('refreshChanges', { id }),
  choose: (id: string, area: string, choice: { accountId: string; name: string } | null) => invoke<Change[]>('chooseSuccessor', { id, area, choice }),
  decide: (id: string, ids: string[] | 'all', decision: 'approve' | 'reject') => invoke<{ decided: number }>('decideChanges', { id, ids, decision }),
  execute: (id: string, comment = false) => invoke<{ executed: number; failed: number; remaining: number }>('executeApproved', { id, comment }),
  handBack: (id: string) => invoke<Change[]>('proposeHandBack', { id }),
  writePlan: (id: string, spaceKey: string) => invoke<{ url: string; version: number }>('writePlanPage', { id, spaceKey }),
  rescan: (id: string) => invoke<void>('rescan', { id }),
  close: (id: string) => invoke<void>('closeHandover', { id }),
  people: (query: string) => invoke<Person[]>('searchPeople', { query }),
};
