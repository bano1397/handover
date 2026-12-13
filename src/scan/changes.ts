// Successor choices, the approval queue, the executor and the plan page.
// Writes only happen in executeApproved and writePlanPage, and only for approved work.
import { Fetcher, getJson, HttpResponse, q } from '../collectors/http';
import {
  Choices, decide, Decision, mergeProposals, ProposedChange, proposeChanges, proposeHandBack, renderPlanPage, SuccessorChoice,
} from '../engine/plan';
import { Store } from '../store/store';

/** Sends a JSON body with a method (PUT/POST). Production passes api.asUser().requestJira etc. */
export type Writer = (method: 'PUT' | 'POST', path: string, body: unknown) => Promise<HttpResponse & { text?(): Promise<string> }>;

async function readyHandover(store: Store, id: string) {
  const h = await store.getHandover(id);
  if (!h) throw new Error('Handover not found.');
  if (h.status !== 'ready') throw new Error(`Handover is ${h.status}; wait until the scan is ready.`);
  return h;
}

export async function refreshProposals(store: Store, id: string) {
  const h = await readyHandover(store, id);
  const [items, choices, existing] = await Promise.all([store.getSnapshot(id), store.getChoices(id), store.getChanges(id)]);
  const merged = mergeProposals(existing, proposeChanges(h.subjectAccountId, items, choices));
  await store.saveChanges(id, merged);
  return merged;
}

export async function chooseSuccessor(store: Store, id: string, area: string, choice: SuccessorChoice | null, actor: string) {
  const h = await readyHandover(store, id);
  if (choice && choice.accountId === h.subjectAccountId) throw new Error('The successor cannot be the person who is leaving.');
  const choices: Choices = await store.getChoices(id);
  if (choice) choices[area] = choice;
  else delete choices[area];
  await store.saveChoices(id, choices);
  await store.audit(id, actor, 'successor-chosen', { area, successor: choice?.name ?? null, accountId: choice?.accountId ?? null });
  return refreshProposals(store, id);
}

export async function decideChanges(store: Store, id: string, ids: string[] | 'all', decision: Decision, actor: string) {
  await readyHandover(store, id);
  const { changes, decided } = decide(await store.getChanges(id), ids, decision, actor, new Date().toISOString());
  await store.saveChanges(id, changes);
  if (decided.length) await store.audit(id, actor, decision === 'approve' ? 'approved' : 'rejected', { count: decided.length, ids: decided.slice(0, 50) });
  return { decided: decided.length, changes };
}

async function reason(res: HttpResponse & { text?(): Promise<string> }) {
  try {
    const body = res.text ? await res.text() : JSON.stringify(await res.json());
    const parsed = JSON.parse(body || '{}');
    return [...(parsed.errorMessages ?? []), ...Object.values(parsed.errors ?? {})].join(' ') || `HTTP ${res.status}`;
  } catch {
    return `HTTP ${res.status}`;
  }
}

/**
 * Runs every approved change once. Each change is marked "executing" before its call, so a
 * crash can never cause a second run; a failure is recorded and the rest continue.
 */
/** Plain-text Jira comment in Atlassian Document Format. */
export function handoverComment(subjectName: string, toName: string, handBack?: boolean) {
  const text = handBack
    ? `Handed back to ${toName} after leave. Approved in the Handover app.`
    : `Reassigned to ${toName} as part of the handover for ${subjectName}. Approved in the Handover app.`;
  return { body: { type: 'doc', version: 1, content: [{ type: 'paragraph', content: [{ type: 'text', text }] }] } };
}

export async function executeApproved(store: Store, id: string, jira: Writer, actor: string, limit = Infinity, opts: { comment?: boolean } = {}) {
  const h = await readyHandover(store, id);
  if (!(await store.tryLock(`exec:${id}`, 2 * 60_000))) throw new Error('Changes for this handover are already being applied.');
  let executed = 0;
  let failed = 0;
  try {
    let changes = await store.getChanges(id);
    // A change left "executing" by a run that timed out is marked failed (it may or may not
    // have been applied in Jira), instead of staying stuck forever. The lock means no run is active.
    if (changes.some((c) => c.status === 'executing')) {
      changes = changes.map((c) => (c.status === 'executing' ? { ...c, status: 'failed', result: 'Interrupted. Check the item in Jira, then approve it again if needed.' } : c));
      await store.saveChanges(id, changes);
    }
    for (const target of changes.filter((c) => c.status === 'approved').slice(0, limit)) {
      // Re-read before each write and patch only this change, so decisions made while
      // applying are kept, and a change another run already picked up is skipped.
      const set = async (patch: Partial<ProposedChange>) => {
        changes = (await store.getChanges(id)).map((c) => (c.id === target.id ? { ...c, ...patch } : c));
        await store.saveChanges(id, changes);
      };
      const fresh = (await store.getChanges(id)).find((c) => c.id === target.id);
      if (fresh?.status !== 'approved') continue;
      await set({ status: 'executing' });
      try {
        const objectId = target.itemRef.split(':').slice(1).join(':');
        const res =
          target.kind === 'reassign'
            ? await jira('PUT', `/rest/api/3/issue/${q(objectId)}/assignee`, { accountId: target.to!.accountId })
            : await jira('PUT', `/rest/api/3/filter/${q(objectId)}/owner`, { accountId: target.to!.accountId });
        if (res.ok) {
          executed++;
          let result = `Done (${res.status})`;
          if (opts.comment && target.kind === 'reassign') {
            // A comment is a courtesy: if it fails, the reassignment still counts as done.
            try {
              const c = await jira('POST', `/rest/api/3/issue/${q(objectId)}/comment`, handoverComment(h.subjectName, target.to!.name, target.handBack));
              result += c.ok ? ', comment added' : `, comment not added: ${await reason(c)}`;
            } catch (e) {
              result += `, comment not added: ${e instanceof Error ? e.message : String(e)}`;
            }
          }
          await set({ status: 'executed', result });
          await store.audit(id, actor, 'executed', { change: target.id, to: target.to!.name, result });
        } else {
          failed++;
          const why = await reason(res);
          await set({ status: 'failed', result: why });
          await store.audit(id, actor, 'failed', { change: target.id, reason: why });
        }
      } catch (e) {
        failed++;
        const why = e instanceof Error ? e.message : String(e);
        await set({ status: 'failed', result: why });
        await store.audit(id, actor, 'failed', { change: target.id, reason: why });
      }
    }
    changes = await store.getChanges(id);
    return { executed, failed, remaining: changes.filter((c) => c.status === 'approved').length, changes };
  } finally {
    await store.unlock(`exec:${id}`);
  }
}

/** Leave mode: queue hand-back changes for what this handover moved. They need approval too. */
export async function proposeHandBackChanges(store: Store, id: string, actor: string) {
  const h = await readyHandover(store, id);
  if (h.mode !== 'leave') throw new Error('Hand-back is only for leave handovers.');
  const changes = await store.getChanges(id);
  const fresh = proposeHandBack(changes).filter((f) => !changes.some((c) => c.id === f.id));
  const named = fresh.map((c) => ({ ...c, to: { accountId: h.subjectAccountId, name: h.subjectName } }));
  await store.saveChanges(id, [...changes, ...named]);
  await store.audit(id, actor, 'hand-back-proposed', { count: named.length });
  return named;
}

/** Creates the plan page in the chosen space, or updates it if this handover already has one. */
export async function writePlanPage(
  store: Store,
  id: string,
  deps: { confluenceRead: Fetcher; confluenceWrite: Writer; siteUrl: string; actor: string; spaceKey: string; aiSummary?: string },
) {
  const h = await readyHandover(store, id);
  const [items, analysis, choices] = await Promise.all([store.getSnapshot(id), store.getAnalysis(id), store.getChoices(id)]);
  const changes = await refreshProposals(store, id);
  const page = renderPlanPage({
    subjectName: h.subjectName, mode: h.mode, effectiveDate: h.effectiveDate, returnDate: h.returnDate,
    items, risks: analysis?.risks ?? [], choices, changes, aiSummary: deps.aiSummary, generatedAt: h.scan?.finishedAt ?? h.createdAt,
  });
  const body = { representation: 'storage', value: page.body };

  let res;
  let version = 1;
  if (h.planPage && h.planPage.spaceKey === deps.spaceKey) {
    // Use the page's current version: people may have edited it in Confluence since.
    const current = await getJson(deps.confluenceRead, `/wiki/api/v2/pages/${q(h.planPage.id)}`).catch(() => undefined);
    version = Math.max(h.planPage.version, Number(current?.version?.number ?? 0)) + 1;
    res = await deps.confluenceWrite('PUT', `/wiki/api/v2/pages/${q(h.planPage.id)}`, {
      id: h.planPage.id, status: 'current', title: page.title, body, version: { number: version, message: 'Updated by Handover' },
    });
  } else {
    const spaces = await getJson(deps.confluenceRead, `/wiki/api/v2/spaces?keys=${q(deps.spaceKey)}&limit=1`);
    const space = spaces.results?.[0];
    if (!space) throw new Error(`No space with key ${deps.spaceKey} that you can see.`);
    res = await deps.confluenceWrite('POST', '/wiki/api/v2/pages', { spaceId: space.id, status: 'current', title: page.title, body });
    // Confluence titles are unique per space: a second handover for the same person and date gets a short id.
    if (res.status === 400) {
      res = await deps.confluenceWrite('POST', '/wiki/api/v2/pages', { spaceId: space.id, status: 'current', title: `${page.title} · ${id.slice(0, 6)}`, body });
    }
  }
  if (!res.ok) {
    const why = await reason(res);
    await store.audit(id, deps.actor, 'plan-failed', { reason: why });
    throw new Error(`Could not write the plan page: ${why}`);
  }
  const saved = await res.json();
  const url = `${deps.siteUrl}/wiki${saved._links?.webui ?? `/pages/${saved.id}`}`;
  await store.updateHandover(id, (x) => ({ ...x, planPage: { id: String(saved.id), url, spaceKey: deps.spaceKey, version, writtenAt: new Date().toISOString() } }));
  await store.audit(id, deps.actor, 'plan-written', { pageId: saved.id, url, version, aiSummary: Boolean(deps.aiSummary) });
  return { pageId: String(saved.id), url, version, title: page.title };
}
