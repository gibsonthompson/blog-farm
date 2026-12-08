'use client';
import { useCallback, useEffect, useMemo, useState } from 'react';
import { api, Select, Seg, useToast, scoreClass, timeAgo, POST_TYPES, STEP_NAMES } from '@/components/ui.js';
import WritePost from '@/components/WritePost.js';
import AddPost from '@/components/AddPost.js';
import { TIMEZONES, nextRun, hourLabel } from '@/lib/schedule.js';

const TABS = [
  { key: 'review', label: 'Review' },
  { key: 'scheduled', label: 'Scheduled' },
  { key: 'published', label: 'Published' },
  { key: 'ideas', label: 'Ideas' },
  { key: 'health', label: 'SEO Health' },
  { key: 'businesses', label: 'Businesses' },
];

export default function Dashboard() {
  const [data, setData] = useState(null);
  const [error, setError] = useState('');
  const [tab, setTab] = useState('review');
  const [biz, setBiz] = useState('all');
  const [writer, setWriter] = useState(null); // null | { preset }
  const [adding, setAdding] = useState(false);
  const [toast, setToast] = useToast();

  const load = useCallback(async () => {
    try { setData(await api('/api/overview')); setError(''); }
    catch (err) { setError(err.message); }
  }, []);
  useEffect(() => { load(); }, [load]);
  useEffect(() => {
    const t = new URLSearchParams(window.location.search).get('tab');
    if (t && TABS.some(x => x.key === t)) setTab(t);
  }, []);

  const businesses = data?.businesses || [];
  const filter = (rows) => biz === 'all' ? rows : rows.filter(r => r.business?.slug === biz);
  const review = filter(data?.review || []);
  const writing = filter(data?.inProgress || []);
  const scheduled = filter(data?.scheduled || []);
  const published = filter(data?.published || []);
  const clicks = published.reduce((s, p) => s + (p.clicks || 0), 0);


  async function logout() {
    await fetch('/api/login', { method: 'DELETE' });
    window.location.href = '/login';
  }

  return (
    <div className="shell">
      <div className="topbar">
        <div className="brand">
          <div className="brand-mark">BF</div>
          <div>
            <div className="brand-name">Blog Farm</div>
            <div className="brand-sub">Nothing goes live until you approve it</div>
          </div>
        </div>
        <button className="btn btn-primary" onClick={() => setAdding(true)} disabled={!businesses.length}>Write A Post</button>
        <button className="btn btn-ghost btn-sm" onClick={logout}>Log Out</button>
      </div>

      {businesses.length > 0 && (
        <div className="biz-bar" role="tablist" aria-label="Business">
          <button className={`biz-pill ${biz === 'all' ? 'on' : ''}`} onClick={() => setBiz('all')}>All</button>
          {businesses.map(b => (
            <button key={b.slug} title={b.name} className={`biz-pill ${biz === b.slug ? 'on' : ''} ${b.active === false ? 'off' : ''}`} onClick={() => setBiz(b.slug)}
              style={biz === b.slug ? { background: bizColor(businesses, b.slug), borderColor: bizColor(businesses, b.slug), color: '#fff' } : undefined}>
              <span className="dot" style={{ background: biz === b.slug ? '#fff' : bizColor(businesses, b.slug), flex: 'none' }} />
              <span className="biz-name">{b.short_name || b.name}</span>
              {b.waiting > 0 && <span className="biz-count">{b.waiting}</span>}
              {b.active === false && <span className="tiny" style={{ opacity: 0.7, flex: 'none' }}>Off</span>}
            </button>
          ))}
        </div>
      )}

      {error && <div className="notice notice-red" style={{ marginBottom: 14 }}>{error}</div>}

      <div className="grid grid-4">
        <Stat label="Waiting For You" value={data ? review.length : '...'} note={review.length ? 'Open one to approve or send back' : 'All caught up'} />
        <Stat label="Scheduled" value={data ? scheduled.length : '...'} note={scheduled[0] ? `Next: ${fmtSlot(scheduled[0].scheduled_for, scheduled[0].business?.timezone)}` : 'Nothing waiting for its day'} />
        <Stat label="Published, Last 120 Days" value={data ? published.length : '...'} note={`${data ? filter(data.published || []).filter(p => p.publish_date >= new Date(Date.now() - 30 * 864e5).toISOString().slice(0, 10)).length : 0} in the last 30 days`} />
        <Stat label="Clicks, Last 28 Days" value={data ? clicks.toLocaleString() : '...'} note={data?.snapshotDate ? `On those posts, as of ${data.snapshotDate}` : 'No Search Console data yet'} />
      </div>

      <div className="tabs" role="tablist">
        {TABS.map(t => {
          const n = t.key === 'review' ? review.length : t.key === 'scheduled' ? scheduled.length : null;
          return (
            <button key={t.key} role="tab" aria-selected={tab === t.key} className={`tab ${tab === t.key ? 'active' : ''}`} onClick={() => setTab(t.key)}>
              {t.label}{n !== null && <span className={`count ${n ? '' : 'zero'}`}>{n}</span>}
            </button>
          );
        })}
      </div>

      {!data && !error && <div className="card empty"><span className="spin" /></div>}
      {data && tab === 'review' && <ReviewTab rows={review} />}
      {data && tab === 'scheduled' && <ScheduledTab rows={scheduled} businesses={businesses} />}
      {data && tab === 'writing' && <WritingTab rows={writing} reload={load} setToast={setToast} />}
      {data && tab === 'published' && <PublishedTab rows={published} />}
      {data && tab === 'ideas' && (
        <IdeasTab businesses={businesses} biz={biz} setBiz={setBiz} setToast={setToast}
          onWriteNow={(preset, slug) => setAdding(slug || true)} reload={load} />
      )}
      {data && tab === 'health' && <HealthTab biz={biz} setToast={setToast} />}
      {data && tab === 'businesses' && <BusinessesTab businesses={businesses} biz={biz} setBiz={setBiz} reload={load} setToast={setToast} />}

      {writer && (
        <WritePost
          businesses={businesses}
          defaultBusiness={writer.slug || (biz !== 'all' ? biz : businesses[0]?.slug)}
          preset={writer.preset}
          onClose={() => { setWriter(null); load(); }}
          onDone={() => load()}
        />
      )}
      {adding && (
        <AddPost businesses={businesses} defaultBusiness={typeof adding === 'string' ? adding : biz !== 'all' ? biz : null} onClose={() => setAdding(false)} />
      )}
      {toast}
    </div>
  );
}

function Stat({ label, value, note }) {
  return (
    <div className="card stat">
      <div className="stat-label">{label}</div>
      <div className="stat-value">{value}</div>
      <div className="stat-note">{note}</div>
    </div>
  );
}

// ── Review ───────────────────────────────────────────────

function ReviewTab({ rows }) {
  if (!rows.length) {
    return (
      <div className="card empty">
        <h3>Nothing Waiting For Review</h3>
        <p>When a draft is ready you get a text with a link straight to it.</p>
      </div>
    );
  }
  return (
    <div className="grid grid-2">
      {rows.map(r => (
        <a key={r.id} href={`/review/${r.id}`} className="card stack" style={{ textDecoration: 'none', gap: 10 }}>
          <div className="row">
            {r.business && <span className="chip">{r.business.name}</span>}
            {r.origin === 'rewrite' && <span className="chip chip-blue">Rewrite</span>}
            {r.status === 'revision_needed'
              ? <span className="chip chip-amber"><span className="dot" />Needs A Look</span>
              : r.status === 'approved'
                ? <span className="chip chip-blue"><span className="dot" />Publishing</span>
                : <span className="chip chip-em"><span className="dot" />Ready</span>}
            <span className="spacer" />
            {r.overall !== null && <span className={`small ${scoreClass(r.overall)}`} style={{ fontWeight: 750 }}>{r.overall}/10</span>}
          </div>
          <h3 style={{ fontSize: 17 }}>{r.title}</h3>
          {r.summary && <p className="small muted clamp-3" style={{ margin: 0 }}>{r.summary}</p>}
          <div className="row tiny muted">
            <span>{r.word_count ? `${r.word_count.toLocaleString()} words` : ''}</span>
            <span>{timeAgo(r.updated_at || r.created_at)}</span>
            {r.problems > 0 && <span className="bad">{r.problems} open issue{r.problems === 1 ? '' : 's'}</span>}
            <span className="spacer" />
            <span className="btn btn-sm btn-primary">Review</span>
          </div>
        </a>
      ))}
    </div>
  );
}

// ── Writing ──────────────────────────────────────────────

function WritingTab({ rows, reload, setToast }) {
  const [busy, setBusy] = useState(null);

  async function nextStep(id) {
    setBusy(id);
    try {
      const res = await api('/api/pipeline', { method: 'POST', body: { action: 'step', postId: id } });
      setToast(res.post?.status === 'pending' ? `Done. Next: ${STEP_NAMES[res.post.pipeline_step] || 'checking'}.` : 'Draft is ready for review.');
    } catch (err) { setToast(err.message); }
    setBusy(null);
    reload();
  }

  async function drop(id) {
    if (!confirm('Delete this draft? It will not be published.')) return;
    try { await api('/api/review', { method: 'POST', body: { id, action: 'reject', reason: 'Deleted while being written' } }); reload(); }
    catch (err) { setToast(err.message); }
  }

  if (!rows.length) {
    return (
      <div className="card empty">
        <h3>Nothing Being Written</h3>
        <p>Use Write A Post, or add ideas and let the autopilot pick them up.</p>
      </div>
    );
  }
  return (
    <div className="card" style={{ padding: '4px 16px' }}>
      <div className="list">
        {rows.map(r => (
          <div className="list-row" key={r.id}>
            <div className="list-main">
              <div className="list-title">{r.title}</div>
              <div className="row tiny muted" style={{ marginTop: 3 }}>
                {r.business && <span>{r.business.name}</span>}
                <span>Next: {STEP_NAMES[r.pipeline_step] || 'Checking'}</span>
                <span>Started {timeAgo(r.created_at)}</span>
                {r.step_attempts > 0 && <span className="bad">Tried {r.step_attempts}x</span>}
              </div>
            </div>
            <button className="btn btn-sm" disabled={busy === r.id} onClick={() => nextStep(r.id)}>
              {busy === r.id ? <><span className="spin" /> Running</> : 'Run Next Step'}
            </button>
            <button className="btn btn-sm btn-ghost btn-danger" onClick={() => drop(r.id)}>Delete</button>
          </div>
        ))}
      </div>
    </div>
  );
}

// ── Published ────────────────────────────────────────────

function ScheduledTab({ rows, businesses }) {
  if (!rows.length) {
    return (
      <div className="card empty">
        <h3>Nothing Scheduled</h3>
        <p>Posts written in a Claude chat and handed to the farm wait here for their publishing day, then go live on their own.</p>
      </div>
    );
  }
  return (
    <div className="grid grid-2">
      {rows.map(r => {
        const c = bizColor(businesses, r.business?.slug);
        return (
          <a key={r.id} href={`/review/${r.id}`} className="card stack" style={{ textDecoration: 'none', gap: 10, borderLeft: `5px solid ${c}` }}>
            <div className="row" style={{ flexWrap: 'wrap' }}>
              <span className="chip" style={{ background: c, borderColor: c, color: '#fff' }}>{fmtSlot(r.scheduled_for, r.business?.timezone)}</span>
              {r.business && <span className="chip">{r.business.name}</span>}
              {r.status === 'submitted'
                ? <span className="chip chip-blue"><span className="dot" />Checking</span>
                : <span className="chip chip-em"><span className="dot" />Checks Passed</span>}
            </div>
            <h3 style={{ fontSize: 17 }}>{r.title}</h3>
            <div className="row tiny muted">
              <span>{r.word_count ? `${r.word_count.toLocaleString()} words` : 'Checked within the hour'}</span>
              <span className="spacer" />
              <span className="btn btn-sm">Open</span>
            </div>
          </a>
        );
      })}
    </div>
  );
}

function PublishedTab({ rows }) {
  if (!rows.length) {
    return <div className="card empty"><h3>No Farm Posts Published Recently</h3><p>Posts you approve show up here with their Search Console numbers.</p></div>;
  }
  return (
    <div className="card" style={{ padding: 6 }}>
      <div className="table-scroll">
        <table className="data">
          <thead>
            <tr><th>Post</th><th>Business</th><th>Published</th><th className="num">Clicks</th><th className="num">Impressions</th><th className="num">Avg Position</th></tr>
          </thead>
          <tbody>
            {rows.map(p => (
              <tr key={p.id}>
                <td style={{ minWidth: 260 }}><a href={p.url} target="_blank" rel="noreferrer" style={{ fontWeight: 650 }}>{p.title}</a></td>
                <td className="muted">{p.business?.name}</td>
                <td className="muted" style={{ whiteSpace: 'nowrap' }}>{p.publish_date}</td>
                <td className="num">{p.clicks ?? '-'}</td>
                <td className="num">{p.impressions ?? '-'}</td>
                <td className="num">{p.position ?? '-'}</td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
    </div>
  );
}

// ── Ideas ────────────────────────────────────────────────

function IdeasTab({ businesses, biz, setBiz, setToast, onWriteNow, reload }) {
  const slug = biz === 'all' ? businesses[0]?.slug : biz;
  const current = businesses.find(b => b.slug === slug);
  const [ideas, setIdeas] = useState(null);
  const [keyword, setKeyword] = useState('');
  const [postType, setPostType] = useState('guide');
  const [notes, setNotes] = useState('');
  const [busy, setBusy] = useState('');

  const load = useCallback(async () => {
    if (!slug) return;
    try { setIdeas((await api(`/api/ideas?business=${slug}`)).ideas); }
    catch (err) { setToast(err.message); }
  }, [slug, setToast]);
  useEffect(() => { setIdeas(null); load(); }, [load]);

  async function act(body, msg) {
    setBusy(body.action + (body.id || ''));
    try { const r = await api('/api/ideas', { method: 'POST', body }); if (msg) setToast(typeof msg === 'function' ? msg(r) : msg); await load(); reload(); }
    catch (err) { setToast(err.message); }
    setBusy('');
  }

  async function add(e) {
    e.preventDefault();
    if (!keyword.trim()) return;
    await act({ action: 'add', businessSlug: slug, keyword, postType, notes }, 'Idea added. The autopilot writes ideas in order.');
    setKeyword(''); setNotes('');
  }

  const upNext = (ideas || []).filter(i => ['pending', 'generating', 'in_review'].includes(i.status));
  const suggested = (ideas || []).filter(i => i.status === 'queued');
  const typeLabel = (v) => POST_TYPES.find(p => p.value === v)?.label || v;

  return (
    <div className="stack" style={{ gap: 14 }}>
      <div className="card">
        <div className="row-between" style={{ marginBottom: 12 }}>
          <div>
            <h3>Add An Idea</h3>
            <div className="small muted">The autopilot only writes from this list{current?.allow_ai_topics ? ', then picks its own topics' : ''}.</div>
          </div>
          {biz === 'all' && (
            <Select value={slug} onChange={setBiz} ariaLabel="Business" style={{ minWidth: 200 }}
              options={businesses.map(b => ({ value: b.slug, label: b.name }))} />
          )}
        </div>
        <form onSubmit={add} className="grid" style={{ gridTemplateColumns: 'minmax(0,2fr) minmax(0,1fr)', gap: 12 }}>
          <div className="field">
            <label className="label" htmlFor="idea-kw">Topic Or Search Phrase</label>
            <input id="idea-kw" className="input" value={keyword} onChange={e => setKeyword(e.target.value)} placeholder="What should the post answer?" />
          </div>
          <div className="field">
            <span className="label">Type Of Post</span>
            <Select value={postType} onChange={setPostType} options={POST_TYPES} ariaLabel="Type of post" />
          </div>
          <div className="field" style={{ gridColumn: '1 / -1' }}>
            <label className="label" htmlFor="idea-notes">Notes For The Writer (Optional)</label>
            <input id="idea-notes" className="input" value={notes} onChange={e => setNotes(e.target.value)} placeholder="Angle, real numbers, stories, what to avoid" />
          </div>
          <div className="row" style={{ gridColumn: '1 / -1', justifyContent: 'flex-end' }}>
            <button type="button" className="btn" disabled={!keyword.trim()} onClick={() => onWriteNow({ keyword, postType, notes }, slug)}>Write It Now</button>
            <button className="btn btn-primary" disabled={!keyword.trim() || busy === 'add'}>Add To Ideas</button>
          </div>
        </form>
      </div>

      <div className="grid grid-2">
        <div className="card">
          <div className="row-between" style={{ marginBottom: 6 }}>
            <h3>Up Next</h3>
            <span className="chip">{upNext.length}</span>
          </div>
          {!ideas ? <div className="empty"><span className="spin" /></div> : !upNext.length ? (
            <p className="small muted">No ideas yet for {current?.name}. Add one above or keep a suggestion.</p>
          ) : (
            <div className="list">
              {upNext.map(i => (
                <div className="list-row" key={i.id}>
                  <div className="list-main">
                    <div className="list-title">{i.title_suggestion || i.target_keyword}</div>
                    <div className="row tiny muted" style={{ marginTop: 3 }}>
                      <span>{typeLabel(i.post_type)}</span>
                      {i.status !== 'pending' && <span className="chip chip-em">{i.status === 'in_review' ? 'In Review' : 'Being Written'}</span>}
                    </div>
                  </div>
                  {i.status === 'pending' && (
                    <>
                      <button className="btn btn-sm" onClick={() => onWriteNow({ keyword: i.target_keyword, postType: i.post_type, notes: i.notes || '', title: i.title_suggestion, queueId: i.id }, slug)}>Write Now</button>
                      <button className="btn btn-sm btn-ghost btn-danger" disabled={busy === 'delete' + i.id} onClick={() => act({ action: 'delete', id: i.id })}>Remove</button>
                    </>
                  )}
                </div>
              ))}
            </div>
          )}
        </div>

        <div className="card">
          <div className="row-between" style={{ marginBottom: 6 }}>
            <h3>Suggested</h3>
            <button className="btn btn-sm" disabled={busy === 'suggest'} onClick={() => act({ action: 'suggest', businessSlug: slug, count: 5 }, r => r.added ? `${r.added} suggestions added.` : 'No new suggestions found.')}>
              {busy === 'suggest' ? <><span className="spin" /> Thinking</> : 'Suggest 5 Ideas'}
            </button>
          </div>
          {!ideas ? <div className="empty"><span className="spin" /></div> : !suggested.length ? (
            <p className="small muted">Suggestions come from what this site already ranks for and the gaps around it. Keep the ones you like.</p>
          ) : (
            <div className="list">
              {suggested.map(i => (
                <div className="list-row" key={i.id}>
                  <div className="list-main">
                    <div className="list-title">{i.title_suggestion || i.target_keyword}</div>
                    {i.notes && <div className="tiny muted clamp-3" style={{ marginTop: 3 }}>{i.notes}</div>}
                  </div>
                  <button className="btn btn-sm btn-primary" onClick={() => act({ action: 'keep', id: i.id })}>Keep</button>
                  <button className="btn btn-sm btn-ghost btn-danger" onClick={() => act({ action: 'delete', id: i.id })}>Drop</button>
                </div>
              ))}
            </div>
          )}
        </div>
      </div>
    </div>
  );
}

// ── Businesses ───────────────────────────────────────────

function BusinessesTab({ businesses, biz, setBiz, reload, setToast }) {
  const current = businesses.find(b => b.slug === biz);
  if (current) return <BusinessDetail b={current} color={bizColor(businesses, current.slug)} setBiz={setBiz} reload={reload} setToast={setToast} />;
  return <BusinessOverview businesses={businesses} setBiz={setBiz} setToast={setToast} />;
}

function BusinessOverview({ businesses, setBiz, setToast }) {
  const [testing, setTesting] = useState(false);
  async function testText() {
    setTesting(true);
    try { await api('/api/test-text', { method: 'POST' }); setToast('Test text sent. Check your phone.'); }
    catch (err) { setToast(err.message); }
    setTesting(false);
  }
  // Three across when it fills every row, otherwise two across (the grid-2 style
  // stretches a last lone tile to full width), so no row is left half empty.
  const cols = businesses.length % 3 === 0 ? 'grid-3' : 'grid-2';
  return (
    <div className="stack" style={{ gap: 14 }}>
      <div className={`grid ${cols}`}>
        {businesses.map((b) => {
          const c = bizColor(businesses, b.slug);
          return (
            <button key={b.slug} className="card biz-tile" style={{ borderTop: `4px solid ${c}` }} onClick={() => setBiz(b.slug)}>
              <div className="row-between" style={{ alignItems: 'flex-start' }}>
                <div style={{ minWidth: 0, textAlign: 'left' }}>
                  <h3 style={{ fontSize: 16 }}>{b.name}</h3>
                  <div className="tiny muted">{b.domain}</div>
                </div>
                <span className={`chip ${(b.publish_days || []).length ? 'chip-em' : 'chip-red'}`}><span className="dot" />{(b.publish_days || []).length ? publishDaysLabel(b) : 'Not Publishing'}</span>
              </div>
              <div className="biz-stats">
                <MiniStat n={b.waiting} label="Waiting" tone={b.waiting ? 'amber' : ''} />
                <MiniStat n={b.scheduled} label="Scheduled" tone={b.scheduled ? 'blue' : ''} />
                <MiniStat n={b.ideas_ready} label="Ideas" />
                <MiniStat n={b.rewrites_left || 0} label="Rewrites" tone={b.rewrites_left ? 'blue' : ''} />
              </div>
              <div className="row tiny" style={{ gap: 6, flexWrap: 'wrap' }}>
                <span className="chip">{b.kind === 'local_service' ? 'Local Business' : 'Online Business'}</span>
                <span className="chip chip-blue">{b.next_slot ? `Next Open Day ${fmtSlot(b.next_slot, b.timezone)}` : 'No Publishing Days Set'}</span>
              </div>
            </button>
          );
        })}
      </div>
      <div className="card row-between">
        <div>
          <h3>Review Texts</h3>
          <div className="small muted">Every finished draft texts you a link to its review page. Send a test to make sure they reach you.</div>
        </div>
        <button className="btn" onClick={testText} disabled={testing}>{testing ? 'Sending...' : 'Send Test Text'}</button>
      </div>
    </div>
  );
}

function MiniStat({ n, label, tone }) {
  return (
    <div className={`mini-stat ${tone ? `mini-${tone}` : ''}`}>
      <div className="mini-n">{n ?? 0}</div>
      <div className="mini-l">{label}</div>
    </div>
  );
}

function BusinessDetail({ b, color, setBiz, reload, setToast }) {
  const [saving, setSaving] = useState('');

  // Every change saves right away: one click, no Save button.
  async function save(patch, label = 'Saved.') {
    setSaving(Object.keys(patch)[0]);
    try { await api('/api/businesses', { method: 'POST', body: { slug: b.slug, ...patch } }); setToast(label); reload(); }
    catch (err) { setToast(err.message); }
    setSaving('');
  }
  const nextm = b.next_slot ? fmtSlot(b.next_slot, b.timezone) : null;

  return (
    <div className="stack" style={{ gap: 14 }}>
      <div className="card row-between" style={{ borderLeft: `5px solid ${color}`, flexWrap: 'wrap', gap: 12 }}>
        <div style={{ minWidth: 0 }}>
          <div className="row" style={{ gap: 8, flexWrap: 'wrap' }}>
            <h3>{b.name}</h3>
            <span className={`chip ${(b.publish_days || []).length ? 'chip-em' : 'chip-red'}`}><span className="dot" />{(b.publish_days || []).length ? publishDaysLabel(b) : 'Not Publishing'}</span>
            {nextm && <span className="chip chip-blue">Next Open Day {nextm}</span>}
          </div>
          <div className="tiny muted" style={{ marginTop: 4 }}>
            <a href={`https://${b.domain}/blog`} target="_blank" rel="noreferrer">https://{b.domain}/blog</a>
          </div>
        </div>
        <button className="btn" onClick={() => setBiz('all')}>All Businesses</button>
      </div>

      <div className="grid grid-4">
        <Stat label="Waiting For You" value={b.waiting} note={b.waiting ? 'In Review' : 'All caught up'} />
        <Stat label="Scheduled" value={b.scheduled || 0} note={b.scheduled ? 'Go live on their own' : 'Nothing queued'} />
        <Stat label="Ideas Ready" value={b.ideas_suggested || 0} note="Topics the Claude chat writes next" />
        <Stat label="Next Open Day" value={nextm ? nextm.split(',')[0] : '-'} note={nextm || 'Set publishing days below'} />
      </div>

      <div className="grid grid-2">
        <PublishingCard b={b} save={save} saving={saving} />
        <div className="card">
          {b.kind === 'local_service'
            ? <LocalKnowledge b={b} setToast={setToast} />
            : <KnowledgeSource b={b} save={save} />}
        </div>
      </div>
    </div>
  );
}

const DAY_NAMES = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'];
const PRESETS = [
  { label: 'Every 3 Hours', hours: [6, 9, 12, 15, 18, 21] },
  { label: 'Twice A Day', hours: [8, 16] },
  { label: 'Once A Day', hours: [9] },
  { label: 'No Runs', hours: [] },
];

function PublishingCard({ b, save, saving }) {
  const days = b.publish_days || [];
  const hour = b.publish_hour ?? 8;
  const tz = TIMEZONES.find(t => t.value === b.timezone) || TIMEZONES[3];
  const toggle = (list, v) => (list.includes(v) ? list.filter(x => x !== v) : [...list, v]).sort((a, c) => a - c);
  const HOURS = [6, 7, 8, 9, 10, 11, 12, 13, 14, 15, 16, 17];
  return (
    <div className="card stack" style={{ gap: 12 }}>
      <div className="row-between" style={{ flexWrap: 'wrap', gap: 8 }}>
        <h3>Publishing Schedule</h3>
        <Seg value={tz.value} onChange={v => save({ timezone: v }, `Times are now ${TIMEZONES.find(t => t.value === v).label}.`)} choices={TIMEZONES.map(t => ({ value: t.value, label: t.label }))} />
      </div>
      <div className="small">
        {days.length
          ? <>Posts go live <b>{days.length === 1 ? 'once a week' : `${days.length} times a week`}</b>, {days.map(d => DAY_NAMES[d]).join(' and ')} at <b>{hourLabel(hour)} {tz.label}</b>. Each post handed over takes the next open day.</>
          : <span className="bad">No publishing days. A Claude chat cannot hand over posts until you pick at least one.</span>}
      </div>
      <div>
        <div className="label" style={{ marginBottom: 6 }}>Days</div>
        <div className="day-grid">
          {DAY_NAMES.map((d, i) => (
            <button key={d} className={`pill-toggle ${days.includes(i) ? 'on' : ''}`} disabled={!!saving}
              onClick={() => save({ publish_days: toggle(days, i) })}>{d}</button>
          ))}
        </div>
      </div>
      <div>
        <div className="label" style={{ marginBottom: 6 }}>Time ({tz.label})</div>
        <div className="hour-grid">
          {HOURS.map(h => (
            <button key={h} className={`pill-toggle ${hour === h ? 'on' : ''}`} disabled={!!saving} onClick={() => save({ publish_hour: h })}>{hourLabel(h)}</button>
          ))}
        </div>
      </div>
      <div className="tiny muted">One post a week per site is the starting point: the farm's own numbers showed more posts did not bring more clicks. Add a second day once a site's Search Console numbers justify it.</div>
    </div>
  );
}

function ScheduleCard({ b, save, saving }) {
  const hours = b.run_hours || [];
  const days = b.run_days?.length ? b.run_days : [0, 1, 2, 3, 4, 5, 6];
  const tz = TIMEZONES.find(t => t.value === b.timezone) || TIMEZONES[3];
  const toggle = (list, v) => (list.includes(v) ? list.filter(x => x !== v) : [...list, v]).sort((a, c) => a - c);
  const same = (a, c) => a.length === c.length && a.every((x, i) => x === c[i]);
  const next = b.active !== false ? nextRun(b) : null;

  return (
    <div className="card stack" style={{ gap: 12 }}>
      <div className="row-between">
        <h3>Schedule</h3>
        <Seg value={tz.value} onChange={v => save({ timezone: v }, `Times are now ${TIMEZONES.find(t => t.value === v).label}.`)} choices={TIMEZONES.map(t => ({ value: t.value, label: t.label }))} />
      </div>
      <div className="small">
        {hours.length
          ? <>Runs <b>{hours.length} time{hours.length === 1 ? '' : 's'} a day</b>, {days.length === 7 ? 'every day' : days.map(d => DAY_NAMES[d]).join(', ')}{next ? <>. Next run <b>{fmtRun(next, b.timezone)}</b>.</> : '.'}</>
          : <span className="bad">No run times. The autopilot will not run on its own.</span>}
      </div>

      <div className="preset-row">
        {PRESETS.map(p => (
          <button key={p.label} className={`pill-toggle ${same(hours, p.hours) ? 'on' : ''}`} onClick={() => save({ run_hours: p.hours })} disabled={!!saving}>{p.label}</button>
        ))}
      </div>

      <div>
        <div className="label" style={{ marginBottom: 6 }}>Days</div>
        <div className="day-grid">
          {DAY_NAMES.map((d, i) => (
            <button key={d} className={`pill-toggle ${days.includes(i) ? 'on' : ''}`} disabled={!!saving}
              onClick={() => { const nd = toggle(days, i); if (nd.length) save({ run_days: nd }); }}>{d}</button>
          ))}
        </div>
      </div>

      <div>
        <div className="label" style={{ marginBottom: 6 }}>Run Times ({tz.label})</div>
        <div className="hour-grid">
          {Array.from({ length: 24 }, (_, h) => (
            <button key={h} className={`pill-toggle ${hours.includes(h) ? 'on' : ''}`} disabled={!!saving} onClick={() => save({ run_hours: toggle(hours, h) })}>{hourLabel(h)}</button>
          ))}
        </div>
      </div>
      <div className="tiny muted">Each run moves drafts forward (research, writing, checks) and starts the next one when there is room. Runs start about 5 minutes past the hour.</div>
    </div>
  );
}

function KnowledgeSource({ b, save }) {
  const [url, setUrl] = useState(b.knowledge_url || '');
  const [kb, setKb] = useState(null);
  useEffect(() => setUrl(b.knowledge_url || ''), [b.knowledge_url]);
  async function checkKb() {
    setKb('checking');
    try { setKb(await api(`/api/businesses?knowledge=${b.slug}`)); }
    catch (err) { setKb({ connected: false, error: err.message }); }
  }
  return (
    <div className="field">
      <label className="label" htmlFor={`k-${b.slug}`}>Product Knowledge Source</label>
      <div className="row" style={{ flexWrap: 'nowrap' }}>
        <input id={`k-${b.slug}`} className="input" placeholder="https:// link to the official knowledge (optional)" value={url}
          onChange={e => setUrl(e.target.value)} onBlur={() => { if (url !== (b.knowledge_url || '')) save({ knowledge_url: url }); }} />
        <button className="btn btn-sm" onClick={checkKb} disabled={!b.knowledge_url}>Check</button>
      </div>
      <div className="tiny muted" style={{ marginTop: 6 }}>
        {kb === 'checking' ? 'Checking...' :
          kb ? (kb.connected ? <span className="good">Connected, {Math.round(kb.chars / 1000)}k characters of product facts.</span> : <span className="bad">{kb.error || 'Not reachable right now.'}</span>) :
          b.knowledge_url ? 'Every draft is written and fact-checked against this.' : 'No source. Drafts use the brand kit for product facts.'}
      </div>
    </div>
  );
}

// One steady color per business, used on the business bar and its tiles.
const BIZ_COLORS = ['#0e9f6e', '#1d4ed8', '#b45309', '#7c3aed', '#be123c', '#0f766e', '#a16207', '#4338ca'];
function bizColor(businesses, slug) {
  const i = [...businesses].map(b => b.slug).sort().indexOf(slug);
  return BIZ_COLORS[(i < 0 ? 0 : i) % BIZ_COLORS.length];
}

// "Tue Dec 15, 8 AM" in the business's own time zone.
function fmtSlot(iso, timezone) {
  if (!iso) return '';
  return new Intl.DateTimeFormat('en-US', { timeZone: timezone || 'America/New_York', weekday: 'short', month: 'short', day: 'numeric', hour: 'numeric' }).format(new Date(iso));
}

function publishDaysLabel(b) {
  const days = b.publish_days || [];
  return days.length === 1 ? `Every ${DAY_NAMES[days[0]]}` : days.map(d => DAY_NAMES[d]).join(' + ');
}

function fmtRun(date, timezone) {
  const tz = TIMEZONES.find(t => t.value === timezone);
  const s = new Intl.DateTimeFormat('en-US', { timeZone: timezone || 'America/New_York', weekday: 'short', hour: 'numeric' }).format(date);
  return `${s}${tz ? ` ${tz.label}` : ''}`;
}

function runLabel(result) {
  if (!result) return 'nothing to do';
  if (/^error/.test(result)) return result.slice(0, 90);
  const map = { publish_approved: 'published an approved post', research: 'started a new draft', rewrite_research: 'started a rewrite', step_1: 'wrote a draft', step_2: 'checked a draft', step_3: 'fixed a draft', no_new_draft: 'no room for a new draft', planned_topics: 'planned new topics', topic_skipped: 'skipped a topic', paused: 'autopilot off', idle: 'nothing to do' };
  const parts = String(result).split(',').map(x => x.replace(/:error$/, ' (error)')).map(x => map[x] || x);
  return [...new Set(parts)].join(', ');
}


// ── Business knowledge (local service businesses) ─────────
// The website is read automatically (daily, and before drafts when it is over
// 6 hours old). Google posts, offers and owner notes are added here.

const NOTE_SOURCES = [
  { value: 'gbp_post', label: 'Google Post', chip: 'chip-blue' },
  { value: 'offer', label: 'Offer', chip: 'chip-amber' },
  { value: 'owner', label: 'Owner Note', chip: 'chip-em' },
  { value: 'website', label: 'Website Change', chip: '' },
];

function LocalKnowledge({ b, setToast }) {
  const [data, setData] = useState(null);
  const [busy, setBusy] = useState('');
  const [adding, setAdding] = useState(false);
  const [note, setNote] = useState({ source: 'gbp_post', title: '', body: '', ends_on: '' });

  const load = useCallback(async () => {
    try { setData(await api(`/api/knowledge?business=${b.slug}`)); } catch (err) { setData({ error: err.message }); }
  }, [b.slug]);
  useEffect(() => { load(); }, [load]);

  async function post(body, label) {
    setBusy(label);
    try { setData(await api('/api/knowledge', { method: 'POST', body: { business: b.slug, ...body } })); return true; }
    catch (err) { setToast(err.message); return false; }
    finally { setBusy(''); }
  }
  async function add() {
    if (await post({ action: 'add', ...note }, 'add')) {
      setNote({ source: note.source, title: '', body: '', ends_on: '' });
      setAdding(false);
      setToast('Added. Every new draft for this business will use it.');
    }
  }

  const site = data?.site;
  const notes = data?.notes || [];
  const src = (v) => NOTE_SOURCES.find(x => x.value === v) || NOTE_SOURCES[2];

  return (
    <div className="field">
      <div className="row-between" style={{ marginBottom: 8 }}>
        <span className="label" style={{ margin: 0 }}>Business Knowledge</span>
        <div className="row" style={{ gap: 8 }}>
          <button className="btn btn-sm" onClick={() => post({ action: 'refresh' }, 'refresh')} disabled={!!busy}>{busy === 'refresh' ? 'Reading Site...' : 'Re-Read Website'}</button>
          <button className="btn btn-sm btn-primary" onClick={() => setAdding(a => !a)}>{adding ? 'Cancel' : 'Add Note'}</button>
        </div>
      </div>

      <div className="tiny" style={{ marginBottom: 10 }}>
        {!data ? <span className="muted">Loading...</span> :
          data.error ? <span className="bad">{data.error}</span> :
          site ? (
            <span className={site.error ? 'bad' : 'good'}>
              Website: {site.pages} pages read {timeAgo(site.crawled_at)}{site.changed_at ? `, last changed ${timeAgo(site.changed_at)}` : ''}.{site.error ? ` Last try failed: ${site.error}` : ''}
            </span>
          ) : <span className="muted">The website has not been read yet. Click Re-Read Website.</span>}
      </div>

      {adding && (
        <div className="card card-tight stack" style={{ gap: 10, marginBottom: 10 }}>
          <Seg value={note.source} onChange={v => setNote(n => ({ ...n, source: v }))} choices={NOTE_SOURCES.map(x => ({ value: x.value, label: x.label }))} />
          <div className="grid grid-2" style={{ gap: 10 }}>
            <input className="input" placeholder="Title (optional)" value={note.title} onChange={e => setNote(n => ({ ...n, title: e.target.value }))} />
            <input className="input" type="date" title="Stop using this after (optional)" value={note.ends_on} onChange={e => setNote(n => ({ ...n, ends_on: e.target.value }))} />
          </div>
          <textarea className="textarea" placeholder={note.source === 'gbp_post' ? 'Paste the Google Business Profile post' : 'What the writer should know (a new service, a price change, a seasonal offer...)'} value={note.body} onChange={e => setNote(n => ({ ...n, body: e.target.value }))} />
          <div className="row-between">
            <span className="tiny muted">Leave the date empty to keep it until you remove it.</span>
            <button className="btn btn-primary btn-sm" onClick={add} disabled={busy === 'add' || note.body.trim().length < 5}>{busy === 'add' ? 'Adding...' : 'Add To Knowledge'}</button>
          </div>
        </div>
      )}

      {notes.length > 0 ? (
        <div className="stack" style={{ gap: 6 }}>
          {notes.map(n => (
            <div key={n.id} className="row-between" style={{ gap: 10, alignItems: 'flex-start', padding: '8px 10px', border: '1px solid var(--line-2)', borderRadius: 10 }}>
              <div style={{ minWidth: 0 }}>
                <div className="row" style={{ gap: 6, marginBottom: 4 }}>
                  <span className={`chip ${src(n.source).chip}`}>{src(n.source).label}</span>
                  <span className="tiny muted">{n.starts_on || String(n.created_at).slice(0, 10)}{n.ends_on ? ` to ${n.ends_on}` : ''}</span>
                </div>
                <div className="small">{n.title ? <strong>{n.title}: </strong> : null}{n.body}</div>
              </div>
              <button className="btn btn-sm btn-ghost" onClick={() => post({ action: 'remove', id: n.id }, `rm-${n.id}`)} disabled={!!busy}>Remove</button>
            </div>
          ))}
        </div>
      ) : data && !data.error ? (
        <div className="tiny muted">No Google posts or notes yet. The website alone is being used.</div>
      ) : null}
    </div>
  );
}


// ── SEO Health ───────────────────────────────────────────
// The weekly SEO rulebook (what search engines reward right now), the weekly
// crawl audit of every live blog URL, and the weekly "what ranks now" research.

const ISSUE_LABELS = {
  status: 'Bad Status', noindex: 'Noindex', title_missing: 'No Title', title_long: 'Title Too Long', title_duplicate: 'Duplicate Title',
  desc_missing: 'No Description', desc_long: 'Description Too Long', desc_short: 'Description Too Short',
  h1_missing: 'No H1', h1_multiple: 'Several H1s', canonical_missing: 'No Canonical', canonical_other: 'Canonical Elsewhere',
  schema_article: 'No Article Schema', schema_breadcrumb: 'No Breadcrumbs', schema_faq: 'No FAQ Schema', schema_invalid: 'Broken Schema',
  faq_missing: 'No FAQ', faq_short: 'Short FAQ', author: 'No Author', date_modified: 'No Updated Date',
  internal_links: 'Few Internal Links', thin: 'Thin Content', fetch: 'Did Not Load',
};

function HealthTab({ biz, setToast }) {
  const [h, setH] = useState(null);
  const [busy, setBusy] = useState('');
  const [open, setOpen] = useState(null); // business slug whose page list is open
  const [showRules, setShowRules] = useState(false);

  const load = useCallback(async () => {
    try { setH(await api(`/api/health?business=${encodeURIComponent(biz)}`)); }
    catch (err) { setToast(err.message); }
  }, [biz, setToast]);
  useEffect(() => { load(); }, [load]);

  async function run(key, url, done) {
    setBusy(key);
    try {
      const res = await api(url);
      setToast(res.skipped || done(res));
      await load();
    } catch (err) { setToast(err.message); }
    setBusy('');
  }

  if (!h) return <div className="card empty"><span className="spin" /></div>;
  const rb = h.rulebook;
  const audits = h.audits || [];

  return (
    <div className="grid" style={{ gap: 14 }}>
      <div className="grid grid-2">
        <div className="card">
          <div className="row-between">
            <h3>This Week&apos;s SEO Rulebook</h3>
            <button className="btn btn-sm" disabled={!!busy} onClick={() => run('rulebook', '/api/cron/seo-research?job=rulebook&force=1', r => `Rulebook refreshed: ${r.rules} rules`)}>
              {busy === 'rulebook' ? <><span className="spin" /> Researching</> : 'Refresh Now'}
            </button>
          </div>
          {!rb ? (
            <p className="small muted" style={{ marginTop: 8 }}>Not researched yet. It refreshes every Monday, or press Refresh Now (takes a minute or two).</p>
          ) : (
            <>
              <p className="tiny muted" style={{ marginTop: 4 }}>Researched {timeAgo(rb.createdAt)}. Every new draft and every editor check follows it.</p>
              <p className="small" style={{ marginTop: 8 }}>{rb.summary}</p>
              {(rb.changes || []).length > 0 && (
                <div className="notice notice-amber small" style={{ marginTop: 10 }}>
                  <strong>Changed since last week:</strong>
                  <ul style={{ margin: '6px 0 0 18px' }}>{rb.changes.map((c, i) => <li key={i}>{c}</li>)}</ul>
                </div>
              )}
              <div className="row" style={{ marginTop: 10 }}>
                <span className="chip">Title {h.limits.title_max_chars} Max</span>
                <span className="chip">Description {h.limits.meta_desc_min} to {h.limits.meta_desc_max}</span>
                <span className="chip">FAQ {h.limits.faq_min_questions}+ Questions</span>
                <span className="chip">{h.limits.min_internal_links}+ Internal Links</span>
                <button className="btn btn-sm btn-ghost" onClick={() => setShowRules(v => !v)}>{showRules ? 'Hide Rules' : `Show All ${rb.rules.length} Rules`}</button>
              </div>
              {showRules && (
                <div className="list" style={{ marginTop: 8 }}>
                  {rb.rules.map((r, i) => (
                    <div className="list-row" key={i} style={{ alignItems: 'flex-start' }}>
                      <span className="chip chip-em" style={{ textTransform: 'capitalize' }}>{String(r.area || '').replace(/_/g, ' ')}</span>
                      <div className="list-main">
                        <div className="small" style={{ fontWeight: 600 }}>{r.rule}</div>
                        <div className="tiny muted">{r.why}{r.source_url && <> <a href={r.source_url} target="_blank" rel="noreferrer">Source</a></>}</div>
                      </div>
                    </div>
                  ))}
                </div>
              )}
            </>
          )}
        </div>

        <div className="card">
          <div className="row-between">
            <h3>What Ranks Right Now</h3>
            {biz !== 'all' && (
              <button className="btn btn-sm" disabled={!!busy} onClick={() => run('serp', `/api/cron/seo-research?job=serp&business=${encodeURIComponent(biz)}`, r => `Researched ${r.saved || 0} search phrases`)}>
                {busy === 'serp' ? <><span className="spin" /> Researching</> : 'Research Now'}
              </button>
            )}
          </div>
          <p className="tiny muted" style={{ marginTop: 4 }}>Each week the top results are checked for upcoming topics and the queries already bringing impressions. The writer reads the latest check for its topic.</p>
          {!(h.serp || []).length ? (
            <p className="small muted" style={{ marginTop: 10 }}>No research yet. It runs daily for whichever business is due, so every business gets a fresh check each week.</p>
          ) : (
            <div className="list" style={{ marginTop: 6, maxHeight: 420, overflowY: 'auto' }}>
              {h.serp.map(s => (
                <div className="list-row" key={s.id} style={{ alignItems: 'flex-start' }}>
                  <div className="list-main">
                    <div className="list-title">{s.keyword}</div>
                    <div className="row tiny muted" style={{ marginTop: 2 }}>
                      {s.business && <span>{s.business.name}</span>}
                      <span>{s.source === 'search_console' ? 'From Search Console' : s.source === 'recent_post' ? 'Recent Post' : 'Upcoming Topic'}</span>
                      {s.recommended_format && <span>Best format: {s.recommended_format}</span>}
                      <span>{timeAgo(s.created_at)}</span>
                    </div>
                    {s.angle && <div className="small" style={{ marginTop: 4 }}>{s.angle}</div>}
                  </div>
                </div>
              ))}
            </div>
          )}
        </div>
      </div>

      {!audits.length && <div className="card empty"><h3>No Businesses</h3></div>}
      <div className="grid grid-2">
        {audits.map(a => (
          <div className="card" key={a.business.slug}>
            <div className="row-between">
              <div>
                <h3>{a.business.name}</h3>
                <div className="tiny muted">{a.runAt ? `Crawled ${timeAgo(a.runAt)}, ${a.pageCount} blog pages` : 'Not crawled yet'}</div>
              </div>
              <div className="row">
                {a.averageScore !== null && a.averageScore !== undefined && (
                  <span className={`chip ${a.averageScore >= 85 ? 'chip-em' : a.averageScore >= 65 ? 'chip-amber' : 'chip-red'}`}>Score {a.averageScore}</span>
                )}
                <button className="btn btn-sm" disabled={!!busy} onClick={() => run(`audit-${a.business.slug}`, `/api/cron/seo-audit?business=${encodeURIComponent(a.business.slug)}`, r => `Crawled ${r.pages} pages, ${r.errors} errors`)}>
                  {busy === `audit-${a.business.slug}` ? <><span className="spin" /> Crawling</> : 'Crawl Now'}
                </button>
              </div>
            </div>
            {a.runAt && (
              <>
                <div className="row" style={{ marginTop: 10 }}>
                  <span className={`chip ${a.errors ? 'chip-red' : 'chip-em'}`}>{a.errors} Errors</span>
                  <span className={`chip ${a.warnings ? 'chip-amber' : 'chip-em'}`}>{a.warnings} Warnings</span>
                  {a.topIssues.map(t => <span className="chip" key={t.code}>{ISSUE_LABELS[t.code] || t.code} x{t.n}</span>)}
                </div>
                <button className="btn btn-sm btn-ghost" style={{ marginTop: 8 }} onClick={() => setOpen(open === a.business.slug ? null : a.business.slug)}>
                  {open === a.business.slug ? 'Hide Pages' : 'Show Pages, Worst First'}
                </button>
              </>
            )}
          </div>
        ))}
      </div>

      {open && (() => {
        const a = audits.find(x => x.business.slug === open);
        if (!a) return null;
        return (
          <div className="card" style={{ padding: 6 }}>
            <div className="table-scroll">
              <table className="data">
                <thead>
                  <tr><th>Page</th><th className="num">Score</th><th>Problems</th><th className="num">Title</th><th className="num">Description</th><th>Schema</th><th className="num">Words</th><th className="num">Links</th></tr>
                </thead>
                <tbody>
                  {a.pages.map(p => (
                    <tr key={p.url}>
                      <td style={{ minWidth: 240 }}><a href={p.url} target="_blank" rel="noreferrer" style={{ fontWeight: 650 }}>{p.url.replace(/^https?:\/\/[^/]+/, '')}</a></td>
                      <td className="num"><span className={p.score >= 85 ? 'good' : p.score >= 65 ? 'ok' : 'bad'}>{p.score}</span></td>
                      <td style={{ minWidth: 260 }}>
                        {(p.issues || []).length === 0 ? <span className="tiny muted">None</span> : (
                          <div className="row" style={{ gap: 4 }}>
                            {(p.issues || []).map((i, k) => <span key={k} title={i.message} className={`chip ${i.level === 'error' ? 'chip-red' : 'chip-amber'}`}>{ISSUE_LABELS[i.code] || i.code}</span>)}
                          </div>
                        )}
                      </td>
                      <td className="num">{p.title_len ?? '-'}</td>
                      <td className="num">{p.desc_len ?? '-'}</td>
                      <td className="tiny muted">{(p.schema_types || []).filter(t => !['Organization', 'Person', 'ImageObject', 'ListItem', 'WebPage', 'Question', 'Answer', 'Blog'].includes(t)).join(', ') || '-'}</td>
                      <td className="num">{p.word_count ?? '-'}</td>
                      <td className="num">{p.internal_links ?? '-'}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          </div>
        );
      })()}
    </div>
  );
}
