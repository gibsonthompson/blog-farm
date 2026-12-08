'use client';
import { useCallback, useEffect, useRef, useState } from 'react';
import { api, scoreClass, timeAgo, useToast } from '@/components/ui.js';

const SCORE_LABELS = [
  ['factual_accuracy', 'Facts'],
  ['usefulness', 'Usefulness'],
  ['originality', 'Originality'],
  ['readability', 'Readability'],
  ['seo', 'SEO'],
  ['brand_fit', 'Brand Fit'],
];

export default function ReviewPage({ params }) {
  const { id } = params;
  const [data, setData] = useState(null);
  const [error, setError] = useState('');
  const [panel, setPanel] = useState(null); // 'changes' | 'reject' | null
  const [notes, setNotes] = useState('');
  const [title, setTitle] = useState('');
  const [desc, setDesc] = useState('');
  const [busy, setBusy] = useState('');
  const [progress, setProgress] = useState('');
  const [done, setDone] = useState(null); // { kind, url }
  const [toast, setToast] = useToast();
  const alive = useRef(true);
  useEffect(() => () => { alive.current = false; }, []);

  const load = useCallback(async () => {
    try {
      const d = await api(`/api/review?id=${id}`);
      setData(d);
      setTitle(d.post.title || '');
      setDesc(d.post.meta_description || '');
      setError('');
      return d;
    } catch (err) { setError(err.message); return null; }
  }, [id]);
  useEffect(() => { load(); }, [load]);

  // A draft still being written (or rewritten) keeps moving while this page is open.
  async function runUntilReady(label) {
    setProgress(label);
    let guard = 0;
    for (;;) {
      if (!alive.current || guard++ > 8) break;
      const r = await api('/api/pipeline', { method: 'POST', body: { action: 'step', postId: id } });
      const p = r.post;
      if (!p || p.status !== 'pending') break;
      setProgress(p.pipeline_step === 3 ? 'Rewriting with your notes...' : p.pipeline_step === 2 ? 'The editor is checking the new version...' : 'Writing...');
    }
    setProgress('');
    await load();
  }

  async function approve() {
    setBusy('approve');
    try {
      const r = await api('/api/review', { method: 'POST', body: { id, action: 'approve', title, meta_description: desc } });
      if (r.published) setDone({ kind: 'published', url: data.liveUrl, warnings: r.warnings || [] });
      else setToast(r.error || 'Approved. Publishing will retry shortly.');
      await load();
    } catch (err) { setToast(err.message); }
    setBusy('');
  }

  async function sendBack() {
    if (!notes.trim()) return;
    setBusy('changes');
    try {
      await api('/api/review', { method: 'POST', body: { id, action: 'changes', notes } });
      setPanel(null); setNotes('');
      await runUntilReady('Rewriting with your notes...');
      setToast('Updated. Have another look.');
    } catch (err) { setToast(err.message); setProgress(''); await load(); }
    setBusy('');
  }

  async function keepSchedule() {
    setBusy('keep');
    try { await api('/api/review', { method: 'POST', body: { id, action: 'keep_schedule' } }); setToast('Kept on the schedule.'); await load(); }
    catch (err) { setToast(err.message); }
    setBusy('');
  }

  async function reject() {
    setBusy('reject');
    try {
      await api('/api/review', { method: 'POST', body: { id, action: 'reject', reason: notes } });
      setDone({ kind: 'rejected' });
      setPanel(null);
      await load();
    } catch (err) { setToast(err.message); }
    setBusy('');
  }

  async function saveEdits() {
    setBusy('save');
    try { await api('/api/review', { method: 'POST', body: { id, action: 'save', title, meta_description: desc } }); setToast('Saved.'); await load(); }
    catch (err) { setToast(err.message); }
    setBusy('');
  }

  if (error) return <div className="shell"><BackLink /><div className="notice notice-red">{error}</div></div>;
  if (!data) return <div className="shell"><BackLink /><div className="card empty"><span className="spin" /></div></div>;

  const { post, business, review, research } = data;
  const decidable = ['awaiting_review', 'revision_needed', 'scheduled'].includes(post.status);
  const byHand = post.origin === 'by_hand';
  const scheduled = post.status === 'scheduled';
  const canKeep = byHand && post.status === 'revision_needed' && !!post.scheduled_for;
  const when = post.scheduled_for ? new Intl.DateTimeFormat('en-US', { timeZone: business.timezone || 'America/New_York', weekday: 'long', month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit' }).format(new Date(post.scheduled_for)) : '';
  const approveLabel = scheduled ? 'Publish Now Instead' : 'Approve And Publish';
  const writing = post.status === 'pending';
  const nextjs = business.publish_mode === 'nextjs';
  const editsDirty = title !== (post.title || '') || desc !== (post.meta_description || '');

  return (
    <div className="shell" style={{ paddingBottom: 120 }}>
      <div className="topbar">
        <BackLink />
        <span className="chip">{business.name}</span>
        <StatusChip status={post.status} />
        {data.rewriteOf && <span className="chip chip-blue">Rewrite</span>}
        <span className="tiny muted">{post.word_count ? `${post.word_count.toLocaleString()} words, ` : ''}created {timeAgo(post.created_at)}{post.revision_count ? `, revised ${post.revision_count}x` : ''}</span>
      </div>

      {data.rewriteOf && !done && (
        <div className="notice notice-em" style={{ marginBottom: 14 }}>
          <b>Rewrite of a live post.</b> Approving replaces <a href={data.rewriteOf.url} target="_blank" rel="noreferrer">{data.rewriteOf.title}</a> at the same address. Open the link to compare with what is live now.
        </div>
      )}
      {done?.kind === 'published' && (
        <div className="notice notice-em" style={{ marginBottom: 14 }}>
          <b>Published.</b> It is live at <a href={done.url} target="_blank" rel="noreferrer">{done.url}</a>
          {done.warnings?.length > 0 && <div className="tiny" style={{ marginTop: 4 }}>Notes: {done.warnings.join('; ')}</div>}
        </div>
      )}
      {!done && scheduled && (
        <div className="notice notice-em" style={{ marginBottom: 14 }}>
          <b>Scheduled.</b> It goes live on its own {when}. Nothing to do unless you want to change something.
        </div>
      )}
      {!done && post.status === 'submitted' && (
        <div className="notice notice-em" style={{ marginBottom: 14 }}>
          <b>Handed over for {when}.</b> The site checks run within the hour.
        </div>
      )}
      {!done && canKeep && (
        <div className="notice notice-amber" style={{ marginBottom: 14 }}>
          <b>The site checks found problems</b> (listed below the post), so it is off the schedule for {when}. Ask the Claude chat to fix them and hand it over again, or keep the date anyway.
        </div>
      )}
      {done?.kind === 'rejected' && <div className="notice notice-amber" style={{ marginBottom: 14 }}>Rejected. Your reason is saved so future drafts avoid the same problem.</div>}
      {progress && <div className="notice notice-em row" style={{ marginBottom: 14 }}><span className="spin" />{progress} This takes a few minutes, keep this page open.</div>}
      {writing && !progress && (
        <div className="notice notice-amber row-between" style={{ marginBottom: 14 }}>
          <span>This draft is still being written.</span>
          <button className="btn btn-sm" onClick={() => runUntilReady('Working on it...')}>Finish It Now</button>
        </div>
      )}

      {review.summary && (
        <div className="card mobile-only" style={{ marginBottom: 14 }}>
          <div className="row-between" style={{ marginBottom: 6 }}>
            <h3>Editor's Review</h3>
            {review.scores?.overall !== undefined && <span className={`small ${scoreClass(review.scores.overall)}`} style={{ fontWeight: 780 }}>{review.scores.overall}/10</span>}
          </div>
          <p className="small" style={{ margin: 0, lineHeight: 1.55 }}>{review.summary}</p>
          {(review.fact_errors.length + (review.validation?.errors?.length || 0)) > 0 && <p className="small bad" style={{ margin: '6px 0 0' }}>Open issues are listed below the post.</p>}
        </div>
      )}

      <div className="review-layout">
        <article className="article">
          <div className="tiny muted" style={{ marginBottom: 6 }}>Preview</div>
          <h1 className="article-title">{post.title}</h1>
          {post.meta_description && <p className="muted" style={{ fontSize: 15, marginBottom: 22 }}>{post.meta_description}</p>}
          <div dangerouslySetInnerHTML={{ __html: post.html || '<p class="muted">No content yet.</p>' }} />
        </article>

        <aside className="review-side">
          {decidable && (
            <div className="card stack desk-actions">
              <button className="btn btn-primary btn-lg btn-block" disabled={!!busy || !!progress} onClick={approve}>{busy === 'approve' ? 'Publishing...' : approveLabel}</button>
              {byHand && !canKeep ? (
                <button className="btn btn-block btn-danger" disabled={!!busy || !!progress} onClick={() => setPanel('reject')}>{scheduled ? 'Take It Off The Schedule' : 'Reject'}</button>
              ) : (
                <div className="grid grid-2" style={{ gap: 8 }}>
                  {canKeep
                    ? <button className="btn btn-block" disabled={!!busy || !!progress} onClick={keepSchedule}>{busy === 'keep' ? 'Saving...' : 'Keep The Date'}</button>
                    : <button className="btn btn-block" disabled={!!busy || !!progress} onClick={() => setPanel('changes')}>Request Changes</button>}
                  <button className="btn btn-block btn-danger" disabled={!!busy || !!progress} onClick={() => setPanel('reject')}>Reject</button>
                </div>
              )}
            </div>
          )}
          <div className="card stack">
            <div className="row-between">
              <h3>Editor's Review</h3>
              {review.scores?.overall !== undefined && (
                <div className="overall"><span className={`overall-n ${scoreClass(review.scores.overall)}`}>{review.scores.overall}</span><span className="muted small">/10</span></div>
              )}
            </div>
            {review.summary ? <p className="small" style={{ margin: 0, lineHeight: 1.55 }}>{review.summary}</p> : <p className="small muted" style={{ margin: 0 }}>No review yet.</p>}
            {Object.keys(review.scores || {}).length > 0 && (
              <div className="scores">
                {SCORE_LABELS.map(([k, label]) => (
                  <div className="score" key={k}>
                    <div className={`score-n ${scoreClass(review.scores[k])}`}>{review.scores[k] ?? '-'}</div>
                    <div className="score-l">{label}</div>
                  </div>
                ))}
              </div>
            )}
          </div>

          {(review.fact_errors.length > 0 || review.validation?.errors?.length > 0 || review.invented_sources.length > 0) && (
            <div className="card stack">
              <h3>Still Open</h3>
              {review.fact_errors.map((f, i) => (
                <div className="fix-item" key={`f${i}`}><b>Fact: {f.claim}</b>{f.correction}</div>
              ))}
              {review.invented_sources.map((s, i) => <div className="fix-item" key={`s${i}`}><b>Source looks made up</b>{s}</div>)}
              {(review.validation?.errors || []).map((e, i) => <div className="fix-item" key={`v${i}`}><b>Site check</b>{e}</div>)}
            </div>
          )}

          {(review.issues.length > 0 || review.suggestions.length > 0) && (
            <div className="card stack">
              <h3>Editor's Notes</h3>
              <ul className="small" style={{ margin: 0, paddingLeft: 18, lineHeight: 1.55 }}>
                {[...review.issues, ...review.suggestions].slice(0, 8).map((x, i) => <li key={i}>{x}</li>)}
              </ul>
            </div>
          )}

          {nextjs && decidable && (
            <div className="card stack">
              <h3>Title And Description</h3>
              <div className="field">
                <label className="label" htmlFor="t">Title <span style={{ color: title.trim().length > 60 ? '#b42318' : undefined }}>({title.trim().length}/60)</span></label>
                <input id="t" className="input" value={title} onChange={e => setTitle(e.target.value)} />
              </div>
              <div className="field">
                <label className="label" htmlFor="d">Search Description <span style={{ color: desc.trim().length > 155 || desc.trim().length < 70 ? '#b42318' : undefined }}>({desc.trim().length}/155)</span></label>
                <textarea id="d" className="textarea" style={{ minHeight: 70 }} value={desc} onChange={e => setDesc(e.target.value)} />
              </div>
              {editsDirty && <button className="btn btn-sm" onClick={saveEdits} disabled={busy === 'save'}>Save Changes</button>}
            </div>
          )}

          <div className="card stack small">
            <h3>Details</h3>
            <div><span className="muted">Search phrase:</span> {post.primary_keyword}</div>
            {research.search_intent && <div><span className="muted">What searchers want:</span> {research.search_intent}</div>}
            {research.unique_angle && <div><span className="muted">Angle:</span> {research.unique_angle}</div>}
            <div style={{ overflowWrap: 'anywhere' }}><span className="muted">Will be live at:</span> {data.liveUrl}</div>
            {research.sources.length > 0 && (
              <div><span className="muted">Sources found:</span>
                <ul style={{ margin: '4px 0 0', paddingLeft: 18 }}>
                  {research.sources.slice(0, 5).map(s => <li key={s.url}><a href={s.url} target="_blank" rel="noreferrer">{s.title || s.url}</a></li>)}
                </ul>
              </div>
            )}
            {post.review_notes && <div style={{ whiteSpace: 'pre-wrap' }}><span className="muted">Your past notes:</span>{'\n'}{post.review_notes}</div>}
          </div>

        </aside>
      </div>

      {decidable && (
        <div className="actionbar">
          <button className="btn btn-danger" disabled={!!busy || !!progress} onClick={() => setPanel('reject')}>{scheduled ? 'Unschedule' : 'Reject'}</button>
          {canKeep
            ? <button className="btn" disabled={!!busy || !!progress} onClick={keepSchedule}>Keep Date</button>
            : !byHand && <button className="btn" disabled={!!busy || !!progress} onClick={() => setPanel('changes')}>Changes</button>}
          <button className="btn btn-primary" disabled={!!busy || !!progress} onClick={approve}>{busy === 'approve' ? 'Publishing' : scheduled ? 'Publish Now' : 'Approve'}</button>
        </div>
      )}

      {panel && (
        <div className="overlay" onMouseDown={e => { if (e.target === e.currentTarget && !busy) setPanel(null); }}>
          <div className="modal" role="dialog" aria-modal="true">
            <div className="modal-head"><h2 style={{ fontSize: 19 }}>{panel === 'changes' ? 'What Should Change?' : 'Why Reject It?'}</h2></div>
            <div className="modal-body stack">
              <p className="small muted" style={{ margin: 0 }}>
                {panel === 'changes'
                  ? 'The writer rewrites the post with your notes, the editor checks it again, and it comes back here. Your notes also guide future drafts.'
                  : 'The post will not be published. Your reason is saved and future drafts are told to avoid it.'}
              </p>
              <textarea className="textarea" autoFocus value={notes} onChange={e => setNotes(e.target.value)}
                placeholder={panel === 'changes' ? 'e.g. Lead with the actual price. Cut the section on history. Add the 3 steps to set up forwarding.' : 'e.g. Too generic, we already cover this in another post.'} />
            </div>
            <div className="modal-foot">
              <button className="btn" onClick={() => setPanel(null)} disabled={!!busy}>Cancel</button>
              {panel === 'changes'
                ? <button className="btn btn-primary" disabled={!notes.trim() || !!busy} onClick={sendBack}>{busy ? 'Sending...' : 'Rewrite It'}</button>
                : <button className="btn btn-danger" disabled={!!busy} onClick={reject}>{busy ? 'Rejecting...' : 'Reject Post'}</button>}
            </div>
          </div>
        </div>
      )}
      {toast}
    </div>
  );
}

function BackLink() {
  return <a href="/" className="btn btn-ghost btn-sm" style={{ marginRight: 'auto' }}>All Posts</a>;
}

function StatusChip({ status }) {
  const map = {
    awaiting_review: ['chip-em', 'Ready For Review'],
    revision_needed: ['chip-amber', 'Needs A Look'],
    pending: ['chip-blue', 'Being Written'],
    approved: ['chip-blue', 'Publishing'],
    submitted: ['chip-blue', 'Being Checked'],
    scheduled: ['chip-em', 'Scheduled'],
    published: ['chip-em', 'Published'],
    rejected: ['chip-red', 'Rejected'],
    archived: ['', 'Archived'],
    retired: ['', 'Taken Down'],
  };
  const [cls, label] = map[status] || ['', status];
  return <span className={`chip ${cls}`}><span className="dot" />{label}</span>;
}
