import { describe, expect, it } from 'vitest';
import fc from 'fast-check';
import { Item } from '../src/domain/types';
import { MemoryKV, Store } from '../src/store/store';
import { decide, mergeProposals, ProposedChange, proposeChanges, proposeHandBack, renderPlanPage } from '../src/engine/plan';
import { chooseSuccessor, decideChanges, executeApproved, proposeHandBackChanges, Writer, writePlanPage } from '../src/scan/changes';

const ME = 'me';
const BOB = { accountId: 'bob', name: 'Bob' };
const it_ = (p: Partial<Item> & { ref: string; type: Item['type'] }): Item => ({
  id: p.ref.split(':')[1], key: p.type === 'issue' ? p.ref.split(':')[1] : undefined, title: p.ref, url: `https://s/${p.ref}`,
  roles: [], open: true, area: 'OPS', facts: {}, fetchedAt: 't', ...p,
});
const ITEMS: Item[] = [
  it_({ ref: 'issue:OPS-1', type: 'issue', roles: ['assignee'] }),
  it_({ ref: 'issue:OPS-2', type: 'issue', roles: ['assignee'] }),
  it_({ ref: 'issue:OPS-3', type: 'issue', roles: ['assignee'], open: false }),
  it_({ ref: 'issue:OPS-4', type: 'issue', roles: ['reporter'] }),
  it_({ ref: 'filter:10', type: 'filter', roles: ['filter-owner'], area: 'filters' }),
  it_({ ref: 'dashboard:7', type: 'dashboard', roles: ['dashboard-owner'], area: 'dashboards' }),
  it_({ ref: 'approval:SD-1:5', type: 'approval', roles: ['approver'] }),
  it_({ ref: 'page:99', type: 'page', roles: ['page-owner'], area: 'DOC', title: 'Runbook <v2> & "notes"' }),
];

describe('proposeChanges', () => {
  it('reassigns only open assigned issues, changes filter owner, and lists manual tasks', () => {
    const c = proposeChanges(ME, ITEMS, { '*': BOB });
    expect(c.filter((x) => x.kind === 'reassign').map((x) => x.itemRef)).toEqual(['issue:OPS-1', 'issue:OPS-2']);
    expect(c.filter((x) => x.kind === 'filterOwner').map((x) => x.itemRef)).toEqual(['filter:10']);
    expect(c.filter((x) => x.kind === 'manual').map((x) => x.itemRef).sort()).toEqual(['approval:SD-1:5', 'dashboard:7', 'page:99']);
    expect(c.every((x) => x.kind === 'manual' ? x.status === 'manual' : x.status === 'proposed')).toBe(true);
  });

  it('proposes no automatic change for an area without a successor', () => {
    const c = proposeChanges(ME, ITEMS, { DOC: BOB });
    expect(c.some((x) => x.kind !== 'manual')).toBe(false);
  });

  it('merge keeps decisions already made', () => {
    const first = decide(proposeChanges(ME, ITEMS, { '*': BOB }), ['reassign:issue:OPS-1'], 'reject', 'm', 't').changes;
    const again = mergeProposals(first, proposeChanges(ME, ITEMS, { '*': { accountId: 'amy', name: 'Amy' } }));
    expect(again.find((x) => x.id === 'reassign:issue:OPS-1')!.status).toBe('rejected');
    expect(again.find((x) => x.id === 'reassign:issue:OPS-2')!.to!.name).toBe('Amy');
  });

  it('merge keeps a waiting hand-back when proposals refresh', () => {
    const moved = proposeChanges(ME, ITEMS, { '*': BOB }).map((c) => (c.id === 'reassign:issue:OPS-1' ? { ...c, status: 'executed' as const } : c));
    const withBack = [...moved, ...proposeHandBack(moved)];
    const again = mergeProposals(withBack, proposeChanges(ME, ITEMS, { '*': BOB }));
    const back = again.find((x) => x.id === 'handback:reassign:issue:OPS-1');
    expect(back?.status).toBe('proposed');
    expect(back?.handBack).toBe(true);
  });

  it('decide never touches anything that is not proposed (property)', () => {
    const statuses = ['proposed', 'approved', 'rejected', 'executing', 'executed', 'failed', 'manual'] as const;
    fc.assert(
      fc.property(fc.array(fc.constantFrom(...statuses), { maxLength: 20 }), fc.constantFrom('approve', 'reject' as const), (ss, d) => {
        const list: ProposedChange[] = ss.map((s, i) => ({ id: `c${i}`, kind: 'reassign', itemRef: `issue:A-${i}`, title: '', url: '', area: 'A', fromAccountId: ME, to: BOB, status: s }));
        const { changes } = decide(list, 'all', d as 'approve' | 'reject', 'm', 't');
        changes.forEach((c, i) => {
          if (ss[i] === 'proposed') expect(c.status).toBe(d === 'approve' ? 'approved' : 'rejected');
          else expect(c).toEqual(list[i]);
        });
      }),
    );
  });
});

describe('approval and execution', () => {
  const setup = async () => {
    const store = new Store(new MemoryKV());
    const h = { id: 'h1', subjectAccountId: ME, subjectName: 'Me', mode: 'leave' as const, effectiveDate: '2026-12-20', returnDate: '2027-01-10', status: 'ready' as const, createdBy: 'm', createdAt: 't' };
    await store.saveHandover(h);
    await store.saveSnapshot('h1', ITEMS);
    const calls: string[] = [];
    const jira: Writer = async (method, path, body) => {
      calls.push(`${method} ${path} ${JSON.stringify(body)}`);
      if (path.includes('OPS-2')) return { status: 400, ok: false, json: async () => ({ errorMessages: ['User cannot be assigned.'] }) };
      return { status: 204, ok: true, json: async () => ({}) };
    };
    return { store, calls, jira };
  };

  it('rejected never runs, approved runs once, a failure does not stop the rest, and every step is audited', async () => {
    const { store, calls, jira } = await setup();
    await chooseSuccessor(store, 'h1', '*', BOB, 'm');
    await decideChanges(store, 'h1', ['reassign:issue:OPS-1'], 'reject', 'm');
    await decideChanges(store, 'h1', 'all', 'approve', 'm');
    const r1 = await executeApproved(store, 'h1', jira, 'm');
    const r2 = await executeApproved(store, 'h1', jira, 'm');
    expect(calls.some((c) => c.includes('OPS-1'))).toBe(false);
    expect(calls.filter((c) => c.includes('OPS-2'))).toHaveLength(1);
    expect(calls.filter((c) => c.includes('/filter/10/owner'))).toEqual(['PUT /rest/api/3/filter/10/owner {"accountId":"bob"}']);
    expect(r1).toMatchObject({ executed: 1, failed: 1 });
    expect(r2).toMatchObject({ executed: 0, failed: 0 });
    const changes = await store.getChanges('h1');
    expect(changes.find((c) => c.id === 'reassign:issue:OPS-2')!.result).toBe('User cannot be assigned.');
    const events = (await store.getAudit('h1')).map((e) => e.event);
    expect(events).toEqual(['successor-chosen', 'rejected', 'approved', 'failed', 'executed']);
  });

  it('adds a comment after a successful reassignment only when asked, and a failed comment keeps the change done', async () => {
    const { store, calls } = await setup();
    const jira: Writer = async (method, path, body) => {
      calls.push(`${method} ${path} ${JSON.stringify(body)}`);
      if (path.endsWith('/comment')) return { status: 403, ok: false, json: async () => ({ errorMessages: ['No permission to comment.'] }) };
      return { status: 204, ok: true, json: async () => ({}) };
    };
    await chooseSuccessor(store, 'h1', '*', BOB, 'm');
    await decideChanges(store, 'h1', ['reassign:issue:OPS-1'], 'approve', 'm');
    const r = await executeApproved(store, 'h1', jira, 'm', Infinity, { comment: true });
    expect(r).toMatchObject({ executed: 1, failed: 0 });
    const comment = calls.find((c) => c.startsWith('POST /rest/api/3/issue/OPS-1/comment'));
    expect(comment).toContain('Reassigned to Bob as part of the handover for Me.');
    const done = (await store.getChanges('h1')).find((c) => c.id === 'reassign:issue:OPS-1')!;
    expect(done.status).toBe('executed');
    expect(done.result).toContain('comment not added: No permission to comment.');
  });

  it('adds no comment unless asked', async () => {
    const { store, calls, jira } = await setup();
    await chooseSuccessor(store, 'h1', '*', BOB, 'm');
    await decideChanges(store, 'h1', ['reassign:issue:OPS-1'], 'approve', 'm');
    await executeApproved(store, 'h1', jira, 'm');
    expect(calls.some((c) => c.includes('/comment'))).toBe(false);
  });

  it('refuses the leaving person as successor and refuses a parallel run', async () => {
    const { store, jira } = await setup();
    await expect(chooseSuccessor(store, 'h1', '*', { accountId: ME, name: 'Me' }, 'm')).rejects.toThrow(/cannot be the person/);
    await store.tryLock('exec:h1');
    await expect(executeApproved(store, 'h1', jira, 'm')).rejects.toThrow(/already being applied/);
  });

  it('leave hand-back only contains items this handover moved', async () => {
    const { store, jira } = await setup();
    await chooseSuccessor(store, 'h1', '*', BOB, 'm');
    await decideChanges(store, 'h1', 'all', 'approve', 'm');
    await executeApproved(store, 'h1', jira, 'm');
    const back = await proposeHandBackChanges(store, 'h1', 'm');
    expect(back.map((c) => c.itemRef).sort()).toEqual(['filter:10', 'issue:OPS-1']);
    expect(back.every((c) => c.status === 'proposed' && c.to!.accountId === ME && c.fromAccountId === 'bob')).toBe(true);
    expect(await proposeHandBackChanges(store, 'h1', 'm')).toEqual([]);
    expect(proposeHandBack(back.map((c) => ({ ...c, status: 'executed' })))).toEqual([]);
  });
});

describe('plan page', () => {
  it('escapes text, links only known items, and labels the AI summary', () => {
    const changes = proposeChanges(ME, ITEMS, { '*': BOB });
    const { title, body } = renderPlanPage({
      subjectName: 'Me', mode: 'exit', effectiveDate: '2026-12-20', items: ITEMS,
      risks: [{ id: 'R3:x', rule: 'R3', name: 'Stuck approval', severity: 'high', itemRefs: ['approval:SD-1:5', 'issue:NOPE-1'], kind: 'inferred', explanation: 'Waiting.' }],
      choices: { '*': BOB }, changes, aiSummary: 'Hand <b>over</b> soon.', generatedAt: 't',
    });
    expect(title).toBe('Handover plan: Me (exit, 2026-12-20)');
    expect(body).toContain('Runbook &lt;v2&gt; &amp; &quot;notes&quot;');
    expect(body).not.toContain('<b>over</b>');
    expect(body).toContain('<h2>AI summary</h2>');
    expect(body).not.toContain('NOPE-1');
    const hrefs = [...body.matchAll(/href="([^"]+)"/g)].map((m) => m[1]);
    const known = new Set(ITEMS.map((i) => i.url));
    expect(hrefs.length).toBeGreaterThan(0);
    for (const h of hrefs) expect(known.has(h)).toBe(true);
  });

  it('creates the page, then updates it with the next version', async () => {
    const store = new Store(new MemoryKV());
    await store.saveHandover({ id: 'h2', subjectAccountId: ME, subjectName: 'Me', mode: 'exit', effectiveDate: '2026-12-20', status: 'ready', createdBy: 'm', createdAt: 't' });
    await store.saveSnapshot('h2', ITEMS);
    const writes: Array<{ m: string; p: string; b: any }> = [];
    const read = async () => ({ status: 200, ok: true, json: async () => ({ results: [{ id: '555', key: 'DOC' }] }) });
    const write: Writer = async (m, p, b) => {
      writes.push({ m, p, b });
      return { status: 200, ok: true, json: async () => ({ id: '777', _links: { webui: '/spaces/DOC/pages/777' } }) };
    };
    const deps = { confluenceRead: read, confluenceWrite: write, siteUrl: 'https://s', actor: 'm', spaceKey: 'DOC' };
    const first = await writePlanPage(store, 'h2', deps);
    const second = await writePlanPage(store, 'h2', { ...deps, aiSummary: 'Short summary.' });
    expect(first.url).toBe('https://s/wiki/spaces/DOC/pages/777');
    expect(writes.map((w) => `${w.m} ${w.p}`)).toEqual(['POST /wiki/api/v2/pages', 'PUT /wiki/api/v2/pages/777']);
    expect(writes[0].b.spaceId).toBe('555');
    expect(second.version).toBe(2);
    expect(writes[1].b.version.number).toBe(2);
    expect((await store.getAudit('h2')).filter((e) => e.event === 'plan-written')).toHaveLength(2);
  });
});

describe('R4 after a successor is chosen', () => {
  it('drops the lead risk for areas that now have a successor', async () => {
    const { withoutChosenLeads } = await import('../src/engine/plan');
    const items = [it_({ ref: 'project:OPS', type: 'project', roles: ['project-lead'] }), it_({ ref: 'project:DOC', type: 'project', roles: ['project-lead'], area: 'DOC' })];
    const risks = ['OPS', 'DOC'].map((a) => ({ id: `R4:project:${a}`, rule: 'R4' as const, name: 'Sole lead', severity: 'medium' as const, itemRefs: [`project:${a}`], kind: 'inferred' as const, explanation: '' }));
    expect(withoutChosenLeads(risks, items, { OPS: BOB }).map((r) => r.id)).toEqual(['R4:project:DOC']);
    expect(withoutChosenLeads(risks, items, { '*': BOB })).toEqual([]);
  });
});
