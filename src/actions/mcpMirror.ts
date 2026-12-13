// External MCP clients reach the app through its Confluence installation, whose
// storage is separate from the Jira installation where handovers are saved.
// The Jira side therefore copies the read-only tool answers into Forge app
// properties on the Jira site, which both installations can read as the app.
import api, { route } from '@forge/api';

const INDEX = 'handover-mcp-index';
const LIMIT = 30000; // app property values must stay under 32 KB
const key = (id: string) => `handover-mcp-${id}`;

export type MirrorEntry = { status: any; gaps: any; successors: any; plan: any; savedAt: string };
export type IndexEntry = { id: string; subject: string; mode: string; status: string; effectiveDate: string; createdBy?: string };

export function isConfluenceContext(context: any): boolean {
  return String(context?.installContext ?? '').includes(':confluence:');
}

/** Shrinks the copied answers until they fit in one app property. */
export function fitMirror(entry: MirrorEntry, limit = LIMIT): MirrorEntry {
  const size = (e: unknown) => JSON.stringify(e).length;
  const e: MirrorEntry = JSON.parse(JSON.stringify(entry));
  const steps: Array<() => void> = [
    () => e.successors?.areas?.forEach((a: any) => a.candidates?.forEach((c: any) => c.breakdown?.forEach((b: any) => (b.evidence = b.evidence?.slice(0, 1))))),
    () => e.gaps?.risks?.forEach((r: any) => (r.evidence = r.evidence?.slice(0, 3))),
    () => e.successors?.areas?.forEach((a: any) => (a.candidates = a.candidates?.slice(0, 3))),
    () => e.gaps && (e.gaps.risks = e.gaps.risks?.slice(0, 20)),
    () => e.successors?.areas?.forEach((a: any) => a.candidates?.forEach((c: any) => c.breakdown?.forEach((b: any) => delete b.evidence))),
    () => e.gaps?.risks?.forEach((r: any) => (r.evidence = r.evidence?.slice(0, 1))),
    () => e.successors && (e.successors.areas = e.successors.areas?.slice(0, 15)),
    () => e.gaps && (e.gaps.risks = e.gaps.risks?.slice(0, 10)),
  ];
  for (const step of steps) {
    if (size(e) <= limit) break;
    step();
    const note = 'Shortened copy for external MCP clients. Open the Handover app in Jira for the full list.';
    if (e.gaps && !('copyNote' in e.gaps)) e.gaps.copyNote = note;
    if (e.successors && !('copyNote' in e.successors)) e.successors.copyNote = note;
  }
  return e;
}

async function putProp(k: string, value: unknown) {
  const r = await api.asApp().requestJira(route`/rest/forge/1/app/properties/${k}`, {
    method: 'PUT',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(value),
  });
  if (!r.ok) console.warn('MCP mirror write failed', k, r.status, (await r.text()).slice(0, 200));
}

async function getProp<T>(k: string): Promise<T | undefined> {
  const r = await api.asApp().requestJira(route`/rest/forge/1/app/properties/${k}`);
  if (r.status === 404) return undefined;
  if (!r.ok) throw new Error(`Could not read the Handover data (${r.status}).`);
  const body = await r.json();
  let value = body && typeof body === 'object' && !Array.isArray(body) && 'value' in body ? body.value : body;
  if (typeof value === 'string') {
    try {
      value = JSON.parse(value);
    } catch {
      /* keep the text */
    }
  }
  return value as T;
}

async function delProp(k: string) {
  await api.asApp().requestJira(route`/rest/forge/1/app/properties/${k}`, { method: 'DELETE' });
}

type Readers = {
  listHandovers: () => Promise<Array<{ id: string; subjectName: string; mode: string; status: string; effectiveDate: string; createdBy: string }>>;
  status: (id: string) => Promise<any>;
  gaps: (id: string) => Promise<any>;
  successors: (id: string) => Promise<any>;
  plan: (id: string) => Promise<any>;
};

/** Jira side: rewrite the index, and the copy for one handover (or all ready ones missing a copy). */
export async function syncMirror(read: Readers, onlyId?: string) {
  try {
    const list = await read.listHandovers();
    const before = (await getProp<IndexEntry[]>(INDEX)) ?? [];
    const index: IndexEntry[] = list.map((h) => ({ id: h.id, subject: h.subjectName, mode: h.mode, status: h.status, effectiveDate: h.effectiveDate, createdBy: h.createdBy }));
    await putProp(INDEX, index);
    for (const old of before) if (!index.some((x) => x.id === old.id)) await delProp(key(old.id));
    const ids = onlyId ? [onlyId] : index.filter((x) => !before.some((b) => b.id === x.id && b.status === x.status)).map((x) => x.id);
    for (const id of ids) {
      if (!index.some((x) => x.id === id)) continue;
      const entry: MirrorEntry = {
        status: await read.status(id),
        gaps: await read.gaps(id),
        successors: await read.successors(id),
        plan: await read.plan(id),
        savedAt: new Date().toISOString(),
      };
      await putProp(key(id), fitMirror(entry));
    }
  } catch (e) {
    console.warn('MCP mirror sync failed', e instanceof Error ? e.message : String(e));
  }
}

/** Confluence side: answer a read tool from the copy. */
export async function readMirror(part: keyof Omit<MirrorEntry, 'savedAt'>, handoverId?: string, actor?: string) {
  // Each MCP caller only sees the handovers they started themselves.
  const index = ((await getProp<IndexEntry[]>(INDEX)) ?? []).filter((x) => actor && x.createdBy === actor);
  const pick = handoverId
    ? index.find((x) => x.id === handoverId)
    : part === 'status' ? index[0] : index.find((x) => x.status === 'ready');
  if (!pick) return { error: index.length ? 'No finished handover yet.' : 'No handover found. Open the Handover app in Jira once, then try again.' };
  const entry = await getProp<MirrorEntry>(key(pick.id));
  if (!entry) return part === 'status' ? { handoverId: pick.id, subject: pick.subject, mode: pick.mode, effectiveDate: pick.effectiveDate, status: pick.status } : { error: 'This handover is not finished yet.' };
  const value = entry[part];
  return value && typeof value === 'object' ? { ...value, copiedAt: entry.savedAt } : value;
}
