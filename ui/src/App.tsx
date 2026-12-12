import { useCallback, useEffect, useMemo, useState } from 'react';
import { router } from '@forge/bridge';
import { api, AuditEntry, Candidate, Change, Choices, Detail, Handover, Item, Mode, Person, Risk } from './api';
import { checklistCsv } from './checklist';

type Route = { view: 'home' } | { view: 'start' } | { view: 'detail'; id: string };
type Tab = 'overview' | 'inventory' | 'risks' | 'successors' | 'changes' | 'audit';

const MAX_SCORE = 3 * 10 + 2 * 5 + 2 + 1;
const today = () => new Date().toISOString().slice(0, 10);
const errText = (e: unknown) =>
  (e instanceof Error ? e.message : String(e)).replace(/^There was an error invoking the function\s*-\s*/i, '');

function Ext({ href, children }: { href?: string; children: React.ReactNode }) {
  if (!href) return <>{children}</>;
  return (
    <a href={href} onClick={(e) => { e.preventDefault(); void router.open(href); }}>
      {children}
    </a>
  );
}

function Legend() {
  return (
    <p className="legend" aria-label="Legend">
      <span className="tag fact">Fact</span> read from Jira or Confluence
      <span className="tag inferred">Inferred</span> from fixed rules
      <span className="tag ai">AI</span> written by Rovo
    </p>
  );
}

function ErrorBox({ error }: { error?: string }) {
  return error ? <div className="error" role="alert">{error}</div> : null;
}

export function App() {
  const [route, setRoute] = useState<Route>({ view: 'home' });
  return (
    <main>
      <header className="top">
        {route.view !== 'home' && <button className="link" onClick={() => setRoute({ view: 'home' })}>← All handovers</button>}
        <p className="muted">Find everything a person is responsible for before they leave, so nothing is lost.</p>
      </header>
      {route.view === 'home' && <Home onOpen={(id) => setRoute({ view: 'detail', id })} onStart={() => setRoute({ view: 'start' })} />}
      {route.view === 'start' && <Start onDone={(id) => setRoute({ view: 'detail', id })} onCancel={() => setRoute({ view: 'home' })} />}
      {route.view === 'detail' && <DetailView id={route.id} onClosed={() => setRoute({ view: 'home' })} />}
    </main>
  );
}

// ---- Home ---------------------------------------------------------------------------

function Home({ onOpen, onStart }: { onOpen: (id: string) => void; onStart: () => void }) {
  const [list, setList] = useState<Handover[]>();
  const [error, setError] = useState<string>();
  useEffect(() => { api.list().then(setList).catch((e) => setError(errText(e))); }, []);
  return (
    <section>
      <div className="row space">
        <h2>Handovers</h2>
        <button className="primary" onClick={onStart}>Start a handover</button>
      </div>
      <ErrorBox error={error} />
      {!list && !error && <p className="muted">Loading…</p>}
      {list && list.length === 0 && (
        <div className="card notice">
          <h3>Try it in one minute</h3>
          <ol>
            <li>Click <strong>Start a handover</strong> and pick a person who has work in Jira or Confluence.</li>
            <li>Choose a mode (exit, leave or role change) and start the scan. It reads only and changes nothing.</li>
            <li>Open <strong>Risks</strong> to see what could be lost, with links to the evidence.</li>
            <li>Open <strong>Successors</strong>, choose someone, then approve changes in <strong>Plan and changes</strong>.</li>
          </ol>
          <p className="muted">Or ask Handover Agent in Rovo Chat: "What would we lose if this person left?"</p>
        </div>
      )}
      {list && list.length > 0 && (
        <table>
          <thead><tr><th>Person</th><th>Mode</th><th>Effective</th><th>Status</th><th>Items</th></tr></thead>
          <tbody>
            {list.map((h) => (
              <tr key={h.id}>
                <td><button className="link" onClick={() => onOpen(h.id)}>{h.subjectName}</button></td>
                <td>{h.mode}</td>
                <td>{h.effectiveDate}{h.returnDate ? ` to ${h.returnDate}` : ''}</td>
                <td><span className={`status ${h.status}`}>{h.status}</span></td>
                <td>{h.scan?.total ?? '–'}</td>
              </tr>
            ))}
          </tbody>
        </table>
      )}
    </section>
  );
}

// ---- Person picker and start form ------------------------------------------------

function PersonPicker({ label, onPick, exclude }: { label: string; onPick: (p: Person) => void; exclude?: string }) {
  const [q, setQ] = useState('');
  const [results, setResults] = useState<Person[]>([]);
  const [busy, setBusy] = useState(false);
  useEffect(() => {
    if (q.trim().length < 2) { setResults([]); return; }
    setBusy(true);
    const t = setTimeout(() => {
      api.people(q).then((r) => setResults(r.filter((p) => p.accountId !== exclude))).catch(() => setResults([])).finally(() => setBusy(false));
    }, 300);
    return () => clearTimeout(t);
  }, [q, exclude]);
  return (
    <div className="picker">
      <label>{label}<input value={q} onChange={(e) => setQ(e.target.value)} placeholder="Type a name" /></label>
      {busy && <span className="muted"> Searching…</span>}
      {results.length > 0 && (
        <ul className="results">
          {results.map((p) => (
            <li key={p.accountId}><button className="link" onClick={() => { onPick(p); setQ(''); setResults([]); }}>{p.displayName}</button></li>
          ))}
        </ul>
      )}
    </div>
  );
}

function Start({ onDone, onCancel }: { onDone: (id: string) => void; onCancel: () => void }) {
  const [person, setPerson] = useState<Person>();
  const [mode, setMode] = useState<Mode>('exit');
  const [effectiveDate, setEffective] = useState(today());
  const [returnDate, setReturn] = useState('');
  const [error, setError] = useState<string>();
  const [busy, setBusy] = useState(false);
  const submit = async () => {
    if (!person) return setError('Choose a person.');
    setBusy(true);
    setError(undefined);
    try {
      const h = await api.start({ subjectAccountId: person.accountId, subjectName: person.displayName, mode, effectiveDate, returnDate: mode === 'leave' ? returnDate : undefined });
      onDone(h.id);
    } catch (e) {
      setError(errText(e));
      setBusy(false);
    }
  };
  return (
    <section className="card">
      <h2>Start a handover</h2>
      {person ? (
        <p>Person: <strong>{person.displayName}</strong> <button className="link" onClick={() => setPerson(undefined)}>Change</button></p>
      ) : (
        <PersonPicker label="Who is leaving or changing role?" onPick={setPerson} />
      )}
      <label>Mode
        <select value={mode} onChange={(e) => setMode(e.target.value as Mode)}>
          <option value="exit">Exit (leaving the company)</option>
          <option value="leave">Leave (coming back later)</option>
          <option value="role-change">Role change</option>
        </select>
      </label>
      <label>Effective date<input type="date" value={effectiveDate} onChange={(e) => setEffective(e.target.value)} /></label>
      {mode === 'leave' && <label>Return date<input type="date" value={returnDate} onChange={(e) => setReturn(e.target.value)} /></label>}
      <ErrorBox error={error} />
      <div className="row">
        <button className="primary" disabled={busy} onClick={submit}>{busy ? 'Starting…' : 'Start scan'}</button>
        <button onClick={onCancel}>Cancel</button>
      </div>
      <p className="muted">The scan reads Jira and Confluence as you, so it only finds what you are allowed to see. Nothing is changed.</p>
    </section>
  );
}

// ---- Detail -------------------------------------------------------------------------

function DetailView({ id, onClosed }: { id: string; onClosed: () => void }) {
  const [d, setD] = useState<Detail>();
  const [tab, setTab] = useState<Tab>('overview');
  const [error, setError] = useState<string>();
  const load = useCallback(() => api.get(id).then((r) => (r.error ? setError(r.error) : setD(r))).catch((e) => setError(errText(e))), [id]);
  useEffect(() => { void load(); }, [load]);
  useEffect(() => {
    if (d?.handover.status !== 'scanning') return;
    const t = setInterval(() => void load(), 4000);
    return () => clearInterval(t);
  }, [d?.handover.status, load]);
  const byRef = useMemo(() => new Map((d?.items ?? []).map((i) => [i.ref, i])), [d]);
  const [busy, setBusy] = useState(false);
  const [confirming, setConfirming] = useState(false);
  const act = async (fn: () => Promise<unknown>) => {
    setBusy(true);
    setError(undefined);
    try { await fn(); await load(); } catch (e) { setError(errText(e)); } finally { setBusy(false); }
  };
  const stuck = d?.handover.status === 'scanning' && Date.now() - Date.parse(d.handover.scan?.startedAt ?? d.handover.createdAt) > 20 * 60_000;

  if (!d) return error ? <ErrorBox error={error} /> : <p className="muted">Loading…</p>;
  const h = d.handover;
  const tabs: Array<[Tab, string]> = [['overview', 'Overview'], ['inventory', 'Inventory'], ['risks', 'Risks'], ['successors', 'Successors'], ['changes', 'Plan and changes'], ['audit', 'Audit']];
  return (
    <section>
      <div className="row space">
        <div>
          <h2>{h.subjectName}</h2>
          <p className="muted">{h.mode} from {h.effectiveDate}{h.returnDate ? `, returning ${h.returnDate}` : ''} · <span className={`status ${h.status}`}>{h.status}</span></p>
        </div>
        <div className="row">
          {(h.status === 'failed' || h.status === 'ready' || stuck) && <button disabled={busy} onClick={() => act(() => api.rescan(id))}>Re-scan</button>}
          {h.status !== 'closed' && (
            confirming
              ? <><span className="muted">Delete stored data? The audit log is kept.</span>
                  <button className="primary" disabled={busy} onClick={() => void act(async () => { await api.close(id); onClosed(); })}>Yes, close and delete</button>
                  <button disabled={busy} onClick={() => setConfirming(false)}>Keep</button></>
              : <button disabled={busy} onClick={() => setConfirming(true)}>Close and delete data</button>
          )}
        </div>
      </div>
      <ErrorBox error={error} />
      {h.status === 'closed' && <p>This handover is closed and its stored data was deleted. The audit log is kept.</p>}
      {stuck && <p className="warn">This scan has not finished after 20 minutes. Re-scan to try again.</p>}
      {h.status === 'scanning' && <p className="progress" role="status">Scanning… current step: {h.scan?.step ?? 'queued'}. This page refreshes by itself.</p>}
      {h.status === 'failed' && <ErrorBox error={`The scan failed: ${h.scan?.error ?? 'unknown error'}`} />}
      {h.status === 'ready' && h.mode === 'leave' && h.returnDate && h.returnDate <= today() && (
        <div className="card notice" role="status">
          <strong>{h.subjectName} is back from {h.returnDate}.</strong> You can hand back the work this handover moved.{' '}
          <button className="link" onClick={() => setTab('changes')}>Go to Plan and changes, then Propose hand-back.</button>
        </div>
      )}
      {h.status === 'ready' && (
        <>
          <nav className="tabs" role="tablist">
            {tabs.map(([k, label]) => (
              <button key={k} role="tab" aria-selected={tab === k} className={tab === k ? 'tab on' : 'tab'} onClick={() => setTab(k)}>{label}</button>
            ))}
          </nav>
          <Legend />
          {tab === 'overview' && <Overview d={d} />}
          {tab === 'inventory' && <Inventory items={d.items} />}
          {tab === 'risks' && <Risks d={d} byRef={byRef} />}
          {tab === 'successors' && <Successors d={d} byRef={byRef} onChange={load} />}
          {tab === 'changes' && <Changes d={d} onChange={load} />}
          {tab === 'audit' && <Audit id={id} />}
        </>
      )}
    </section>
  );
}

function Overview({ d }: { d: Detail }) {
  const s = d.summary;
  const a = d.analysis;
  const sev = (k: string) => a?.risks.filter((r) => r.severity === k).length ?? 0;
  const openAreas = [...new Set(d.items.filter((i) => i.open).map((i) => i.area))];
  const uncovered = openAreas.filter((x) => !(d.choices[x] ?? d.choices['*'])).length;
  return (
    <div className="grid">
      <p className="wide headline">
        <strong>{d.handover.subjectName}</strong>: {s.total} responsibilities, {a?.risks.length ?? 0} risks ({sev('high')} high),{' '}
        {uncovered === 0 ? 'every area has a successor.' : `${uncovered} of ${openAreas.length} areas with open work have no successor yet.`}
      </p>
      <div className="card fact"><h3>Responsibilities</h3><p className="big">{s.total}</p><p>{s.open} open</p></div>
      <div className="card inferred"><h3>Risks</h3><p className="big">{a?.risks.length ?? 0}</p><p>{sev('high')} high · {sev('medium')} medium · {sev('low')} low</p></div>
      <div className="card"><h3>Successor data</h3><p>{a?.teamSource === 'twg' ? 'Teamwork Graph and Jira/Confluence history' : 'Jira and Confluence history only'}</p></div>
      <div className="card"><h3>Plan page</h3>{d.handover.planPage ? <p><Ext href={d.handover.planPage.url}>Open plan (version {d.handover.planPage.version})</Ext></p> : <p>Not written yet</p>}</div>
      <div className="card wide fact">
        <h3>By type</h3>
        <p>{Object.entries(s.byType).map(([k, v]) => `${v} ${k}`).join(' · ')}</p>
        <h3>By role</h3>
        <p>{Object.entries(s.byRole).map(([k, v]) => `${v} ${k}`).join(' · ')}</p>
        {s.hidden > 0 && <p className="warn">{s.hidden} items exist but are not visible to you.</p>}
        {[...(s.warnings ?? []), ...(a?.warnings ?? [])].map((w) => <p key={w} className="warn">{w}</p>)}
      </div>
    </div>
  );
}

function Inventory({ items }: { items: Item[] }) {
  const [filter, setFilter] = useState('');
  const [openOnly, setOpenOnly] = useState(true);
  const shown = items.filter((i) => (!openOnly || i.open) && (!filter || `${i.key ?? ''} ${i.title} ${i.area}`.toLowerCase().includes(filter.toLowerCase())));
  const areas = [...new Set(shown.map((i) => i.area))].sort();
  return (
    <div>
      <div className="row">
        <label>Filter<input value={filter} onChange={(e) => setFilter(e.target.value)} placeholder="Key, title or area" /></label>
        <label className="check"><input type="checkbox" checked={openOnly} onChange={(e) => setOpenOnly(e.target.checked)} /> Open only</label>
        <span className="muted">{shown.length} items</span>
      </div>
      {areas.map((a) => {
        const inA = shown.filter((i) => i.area === a);
        return (
          <details key={a} open={areas.length <= 3}>
            <summary><strong>{a}</strong> · {inA.length}</summary>
            <table>
              <tbody>
                {inA.slice(0, 100).map((i) => (
                  <tr key={i.ref}>
                    <td className="nowrap">{i.type}</td>
                    <td><Ext href={i.url}>{i.key ? `${i.key}: ` : ''}{i.title}</Ext></td>
                    <td>{i.roles.map((r) => <span key={r} className="chip">{r}</span>)}</td>
                    <td className="nowrap">{i.status ?? ''}{i.priority ? ` · ${i.priority}` : ''}</td>
                  </tr>
                ))}
              </tbody>
            </table>
            {inA.length > 100 && <p className="muted">{inA.length - 100} more. Use the filter to narrow down.</p>}
          </details>
        );
      })}
    </div>
  );
}

function Evidence({ refs, byRef, max = 5 }: { refs: string[]; byRef: Map<string, Item>; max?: number }) {
  const known = refs.map((r) => byRef.get(r)).filter((i): i is Item => Boolean(i));
  return (
    <span>
      {known.slice(0, max).map((i, n) => (
        <span key={i.ref}>{n > 0 && ', '}<Ext href={i.url}>{i.key ?? i.title}</Ext></span>
      ))}
      {known.length > max && ` and ${known.length - max} more`}
    </span>
  );
}

function Risks({ d, byRef }: { d: Detail; byRef: Map<string, Item> }) {
  const a = d.analysis;
  if (!a) return <p>This handover was scanned before risk analysis existed. Start a new handover to see risks.</p>;
  return (
    <div>
      {a.risks.length === 0 && <p>No risks found by the rules.</p>}
      {a.risks.map((r: Risk) => (
        <article key={r.id} className={`card inferred sev-${r.severity}`}>
          <p><span className={`sev ${r.severity}`}>{r.severity}</span> <strong>{r.rule} {r.name}</strong></p>
          <p>{r.explanation}</p>
          {r.why && <p className="why"><strong>Why it matters:</strong> {r.why}</p>}
          <p className="muted">Evidence: <Evidence refs={r.itemRefs} byRef={byRef} /></p>
        </article>
      ))}
      <h3>Rules</h3>
      <ul>
        {a.rules.map((r) => <li key={r.rule}>{r.rule} {r.name}: {r.evaluated ? 'checked' : 'not checked'}{r.note ? `. ${r.note}` : ''}</li>)}
      </ul>
    </div>
  );
}

function Successors({ d, byRef, onChange }: { d: Detail; byRef: Map<string, Item>; onChange: () => void }) {
  const [busy, setBusy] = useState<string>();
  const [error, setError] = useState<string>();
  const choices: Choices = d.choices ?? {};
  const choose = async (area: string, c: { accountId: string; name: string } | null) => {
    setBusy(area);
    setError(undefined);
    try {
      await api.choose(d.handover.id, area, c);
      onChange();
    } catch (e) {
      setError(errText(e));
    } finally {
      setBusy(undefined);
    }
  };
  const a = d.analysis;
  return (
    <div>
      <ErrorBox error={error} />
      <div className="card">
        <h3>Default successor for every other area</h3>
        {choices['*'] ? (
          <p>Chosen: <strong>{choices['*'].name}</strong> <button className="link" onClick={() => choose('*', null)}>Clear</button></p>
        ) : (
          <PersonPicker label="Choose a person" exclude={d.handover.subjectAccountId} onPick={(p) => choose('*', { accountId: p.accountId, name: p.displayName })} />
        )}
      </div>
      {!a && <p>No suggestions for this handover.</p>}
      {a?.successors.map((s) => (
        <section key={s.area} className="card">
          <div className="row space">
            <h3>{s.area} <span className="muted">({s.kind})</span></h3>
            {choices[s.area] && <p>Chosen: <strong>{choices[s.area].name}</strong> <button className="link" disabled={busy === s.area} onClick={() => choose(s.area, null)}>Clear</button></p>}
          </div>
          {s.candidates.length === 0 && <p className="muted">No eligible candidates found from the data.</p>}
          <div className="grid">
            {s.candidates.map((c: Candidate) => (
              <div key={c.accountId} className="card inferred">
                <p><strong>{c.name}</strong> · score {c.score}</p>
                <div className="bar" aria-label={`Score ${c.score} of ${MAX_SCORE}`}><div style={{ width: `${Math.max(0, Math.min(100, (c.score / MAX_SCORE) * 100))}%` }} /></div>
                <ul className="breakdown">
                  {c.breakdown.map((b) => (
                    <li key={b.label}>
                      <span className="pts">{b.points > 0 ? `+${b.points}` : b.points}</span> {b.label}
                      {b.detail ? ` (${b.detail})` : ''}
                      {b.itemRefs.length > 0 && <>: <Evidence refs={b.itemRefs} byRef={byRef} max={3} /></>}
                    </li>
                  ))}
                </ul>
                <button disabled={busy === s.area || choices[s.area]?.accountId === c.accountId} onClick={() => choose(s.area, { accountId: c.accountId, name: c.name })}>
                  {choices[s.area]?.accountId === c.accountId ? 'Chosen' : 'Choose'}
                </button>
              </div>
            ))}
          </div>
          <PersonPicker label="Or choose someone else" exclude={d.handover.subjectAccountId} onPick={(p) => choose(s.area, { accountId: p.accountId, name: p.displayName })} />
        </section>
      ))}
      <p className="muted">Suggestions use a fixed formula: 3 × shared items (max 10) + 2 × recent activity (max 5) + 2 × same team + 1 × fit − 3 × overload. You decide.</p>
    </div>
  );
}

function Changes({ d, onChange }: { d: Detail; onChange: () => void }) {
  const id = d.handover.id;
  const [changes, setChanges] = useState<Change[]>();
  const [filter, setFilter] = useState<Change['status'] | 'all'>('proposed');
  const [selected, setSelected] = useState<Set<string>>(new Set());
  const [msg, setMsg] = useState<string>();
  const [error, setError] = useState<string>();
  const [busy, setBusy] = useState(false);
  const [space, setSpace] = useState(d.handover.planPage?.spaceKey ?? '');
  const [showCsv, setShowCsv] = useState(false);
  const [comment, setComment] = useState(false);
  const reload = useCallback(() => api.refresh(id).then(setChanges).catch((e) => setError(errText(e))), [id]);
  useEffect(() => { void reload(); }, [reload]);

  const run = async (fn: () => Promise<void>) => {
    setBusy(true);
    setError(undefined);
    setMsg(undefined);
    try { await fn(); } catch (e) { setError(errText(e)); } finally { setBusy(false); await reload(); }
  };
  const decide = (ids: string[] | 'all', decision: 'approve' | 'reject') =>
    run(async () => {
      const r = await api.decide(id, ids, decision);
      setMsg(`${r.decided} change(s) ${decision === 'approve' ? 'approved' : 'rejected'}.`);
      setSelected(new Set());
    });
  const apply = () =>
    run(async () => {
      let done = 0;
      let failed = 0;
      for (let guard = 0; guard < 200; guard++) {
        const r = await api.execute(id, comment);
        done += r.executed;
        failed += r.failed;
        setMsg(`Applying… ${done} done, ${failed} failed, ${r.remaining} left.`);
        if (r.remaining === 0 || r.executed + r.failed === 0) break;
      }
      setMsg(`Applied: ${done} done, ${failed} failed.`);
    });
  const writePlan = () =>
    run(async () => {
      const r = await api.writePlan(id, space.trim());
      setMsg(`Plan page ${r.version > 1 ? 'updated' : 'created'}.`);
      onChange();
    });

  if (!changes) return <p className="muted">Loading…</p>;
  const count = (s: Change['status']) => changes.filter((c) => c.status === s).length;
  const shown = changes.filter((c) => filter === 'all' || c.status === filter);
  const toggle = (cid: string) => setSelected((s) => { const n = new Set(s); n.has(cid) ? n.delete(cid) : n.add(cid); return n; });

  return (
    <div>
      <ErrorBox error={error} />
      {msg && <p className="ok" role="status">{msg}</p>}
      <section className="card">
        <h3>Plan page</h3>
        {d.handover.planPage && <p><Ext href={d.handover.planPage.url}>Open the plan page</Ext> (version {d.handover.planPage.version})</p>}
        <div className="row">
          <label>Confluence space key<input value={space} onChange={(e) => setSpace(e.target.value)} placeholder="e.g. ITO" /></label>
          <button className="primary" disabled={busy || !space.trim()} onClick={writePlan}>{d.handover.planPage ? 'Update plan page' : 'Create plan page'}</button>
        </div>
        <p className="muted">To add an <span className="tag ai">AI</span> summary, ask Handover Agent in Rovo Chat to draft the plan.</p>
      </section>

      <section className="card">
        <h3>Changes</h3>
        <p>
          {count('proposed')} waiting for approval · {count('approved')} approved · {count('executed')} done · {count('failed')} failed · {count('rejected')} rejected · {count('manual')} manual tasks
        </p>
        {changes.length === 0 && <p>No changes yet. Choose successors first.</p>}
        <div className="row">
          <button disabled={busy || selected.size === 0} onClick={() => decide([...selected], 'approve')}>Approve selected ({selected.size})</button>
          <button disabled={busy || selected.size === 0} onClick={() => decide([...selected], 'reject')}>Reject selected</button>
          <button disabled={busy || count('proposed') === 0} onClick={() => decide('all', 'approve')}>Approve all waiting</button>
          <button className="primary" disabled={busy || count('approved') === 0} onClick={apply}>Apply approved changes ({count('approved')})</button>
          {d.handover.mode === 'leave' && <button disabled={busy} onClick={() => run(async () => { const r = await api.handBack(id); setMsg(`${r.length} hand-back change(s) proposed.`); })}>Propose hand-back</button>}
        </div>
        <label className="check"><input type="checkbox" checked={comment} onChange={(e) => setComment(e.target.checked)} /> Add a comment to each reassigned issue, so the new owner knows why</label>
        <p className="muted">Nothing changes in Jira until you approve and apply. Changes run as you, with your permissions.</p>
        <label>Show
          <select value={filter} onChange={(e) => { setFilter(e.target.value as typeof filter); setSelected(new Set()); }}>
            {['proposed', 'approved', 'executed', 'failed', 'rejected', 'manual', 'all'].map((s) => <option key={s} value={s}>{s}</option>)}
          </select>
        </label>
        <table>
          <thead><tr><th></th><th>Item</th><th>Change</th><th>To</th><th>Status</th></tr></thead>
          <tbody>
            {shown.slice(0, 200).map((c) => (
              <tr key={c.id}>
                <td>{c.status === 'proposed' && <input type="checkbox" aria-label={`Select ${c.title}`} checked={selected.has(c.id)} onChange={() => toggle(c.id)} />}</td>
                <td><Ext href={c.url}>{c.itemRef.startsWith('issue:') ? `${c.itemRef.slice(6)}: ` : ''}{c.title}</Ext></td>
                <td>{c.kind === 'reassign' ? 'Reassign issue' : c.kind === 'filterOwner' ? 'Change filter owner' : c.task}{c.handBack ? ' (hand-back)' : ''}</td>
                <td>{c.to?.name ?? ''}</td>
                <td><span className={`status ${c.status}`}>{c.status}</span>{c.result && c.status === 'failed' ? `: ${c.result}` : ''}</td>
              </tr>
            ))}
          </tbody>
        </table>
        {shown.length > 200 && <p className="muted">Showing 200 of {shown.length}.</p>}
        <div className="row">
          <button disabled={changes.length === 0} onClick={() => setShowCsv((v) => !v)}>{showCsv ? 'Hide checklist' : 'Export checklist (CSV)'}</button>
          {showCsv && (
            <button onClick={() => {
              const text = checklistCsv(changes);
              navigator.clipboard?.writeText(text).then(() => setMsg('Checklist copied. Paste it into a sheet or a ticket.'), () => setMsg('Select the text below and copy it.'));
            }}>Copy</button>
          )}
        </div>
        {showCsv && <textarea className="csv" readOnly rows={8} value={checklistCsv(changes)} onFocus={(e) => e.currentTarget.select()} aria-label="Checklist as CSV" />}
      </section>
    </div>
  );
}

function Audit({ id }: { id: string }) {
  const [log, setLog] = useState<AuditEntry[]>();
  useEffect(() => { api.audit(id).then(setLog).catch(() => setLog([])); }, [id]);
  if (!log) return <p className="muted">Loading…</p>;
  return (
    <ol className="timeline">
      {[...log].reverse().map((e, n) => (
        <li key={`${e.ts}${n}`}>
          <time>{new Date(e.ts).toLocaleString()}</time> <strong>{e.event}</strong>
          {e.details && <span className="muted"> {Object.entries(e.details).filter(([k]) => k !== 'ids').map(([k, v]) => `${k}: ${typeof v === 'object' ? JSON.stringify(v) : v}`).join(' · ')}</span>}
        </li>
      ))}
    </ol>
  );
}
