'use client';
import { useEffect, useRef, useState } from 'react';
import { api, Select, POST_TYPES } from './ui.js';

const STAGES = ['Research', 'Write', 'Check', 'Ready'];

function stageIndex(post) {
  if (!post) return 0;
  if (post.status !== 'pending') return 3;
  if (post.pipeline_step === 1) return 1;
  return 2; // checking or fixing
}

/**
 * Write A Post. Starts a draft and keeps running its steps while the window is
 * open. Closing it is fine: the draft stays in Writing, and the autopilot (or the
 * Run Next Step button) finishes it.
 *
 * props: businesses, defaultBusiness, preset ({ keyword, postType, notes, title, queueId }), onClose, onDone
 */
export default function WritePost({ businesses, defaultBusiness, preset, onClose, onDone }) {
  const [biz, setBiz] = useState(defaultBusiness || businesses[0]?.slug);
  const [keyword, setKeyword] = useState(preset?.keyword || '');
  const [postType, setPostType] = useState(preset?.postType || 'guide');
  const [notes, setNotes] = useState(preset?.notes || '');
  const [running, setRunning] = useState(false);
  const [post, setPost] = useState(null);
  const [error, setError] = useState('');
  const [blocked, setBlocked] = useState(null);
  const alive = useRef(true);
  useEffect(() => () => { alive.current = false; }, []);

  async function run(force = false) {
    setRunning(true); setError(''); setBlocked(null);
    try {
      const start = await api('/api/pipeline', {
        method: 'POST',
        body: { action: 'start', businessSlug: biz, keyword, postType, notes, titleSuggestion: preset?.title || null, queueId: preset?.queueId || null, force },
      });
      if (start.blocked) { setBlocked(start); setRunning(false); return; }
      let current = start.post;
      setPost(current);
      while (alive.current && current && current.status === 'pending') {
        const next = await api('/api/pipeline', { method: 'POST', body: { action: 'step', postId: current.id } });
        current = next.post;
        if (alive.current) setPost(current);
      }
      if (alive.current) onDone && onDone(current);
    } catch (err) {
      if (alive.current) setError(`${err.message}. The draft is saved in Writing, you can run the next step from there.`);
    } finally {
      if (alive.current) setRunning(false);
    }
  }

  const idx = stageIndex(post);
  const finished = post && post.status !== 'pending';

  return (
    <div className="overlay" onMouseDown={e => { if (e.target === e.currentTarget && !running) onClose(); }}>
      <div className="modal" role="dialog" aria-modal="true" aria-labelledby="wp-title">
        <div className="modal-head row-between">
          <h2 id="wp-title" style={{ fontSize: 20 }}>Write A Post</h2>
          <button className="btn btn-ghost btn-sm" onClick={onClose} aria-label="Close">Close</button>
        </div>

        {!post ? (
          <div className="modal-body stack" style={{ gap: 14 }}>
            <div className="grid grid-2" style={{ gap: 12 }}>
              <div className="field">
                <span className="label">Business</span>
                <Select value={biz} onChange={setBiz} ariaLabel="Business"
                  options={businesses.map(b => ({ value: b.slug, label: b.name }))} />
              </div>
              <div className="field">
                <span className="label">Type Of Post</span>
                <Select value={postType} onChange={setPostType} ariaLabel="Type of post" options={POST_TYPES} />
              </div>
            </div>
            <div className="field">
              <label className="label" htmlFor="wp-kw">Topic Or Search Phrase</label>
              <input id="wp-kw" className="input" placeholder="e.g. how much do AI receptionist agencies charge" value={keyword} onChange={e => setKeyword(e.target.value)} />
            </div>
            <div className="field">
              <label className="label" htmlFor="wp-notes">Notes For The Writer (Optional)</label>
              <textarea id="wp-notes" className="textarea" placeholder="Angle, points to cover, things to avoid, real numbers or stories to use" value={notes} onChange={e => setNotes(e.target.value)} />
            </div>
            {blocked && (
              <div className="notice notice-amber">
                <b>This may repeat an existing post.</b> {blocked.reason}
                <div className="row" style={{ marginTop: 10 }}>
                  <button className="btn btn-sm" onClick={() => run(true)}>Write It Anyway</button>
                </div>
              </div>
            )}
            {error && <div className="notice notice-red">{error}</div>}
          </div>
        ) : (
          <div className="modal-body stack" style={{ gap: 14 }}>
            <div className="steps">
              {STAGES.map((s, i) => (
                <div key={s} className={`step ${i < idx || (finished && i === 3) ? 'done' : i === idx ? 'on' : ''}`}>{s}</div>
              ))}
            </div>
            <div className="card card-tight" style={{ boxShadow: 'none' }}>
              <div className="small muted">Draft</div>
              <div style={{ fontWeight: 700, marginTop: 2 }}>{post.title}</div>
              {!finished && (
                <div className="row small muted" style={{ marginTop: 8 }}>
                  <span className="spin" />
                  {post.pipeline_step === 1 ? 'Writing the draft. This takes about two to three minutes.' : post.pipeline_step === 3 ? 'Fixing what the editor found.' : 'The editor is checking facts and quality.'}
                </div>
              )}
              {finished && (
                <div className="notice notice-em" style={{ marginTop: 10 }}>
                  {post.status === 'awaiting_review' ? 'Ready for your review.' : 'Ready, with a few things flagged for you to look at.'}
                </div>
              )}
            </div>
            {error && <div className="notice notice-red">{error}</div>}
            {!finished && <div className="tiny muted">You can close this window. The draft keeps its place in Writing.</div>}
          </div>
        )}

        <div className="modal-foot">
          {!post && (
            <button className="btn btn-primary" disabled={running || !keyword.trim() || !biz} onClick={() => run(false)}>
              {running ? <><span className="spin" /> Researching</> : 'Start Writing'}
            </button>
          )}
          {finished && <a className="btn btn-primary" href={`/review/${post.id}`}>Open Review</a>}
          {post && !finished && <button className="btn" onClick={onClose}>Close</button>}
        </div>
      </div>
    </div>
  );
}
