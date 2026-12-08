'use client';
import { useEffect, useState } from 'react';
import { api, Select } from './ui.js';

/**
 * Write A Post, by hand (no API cost).
 * 1. Copy the writing brief for a business and paste it into Claude Code or claude.ai.
 * 2. Paste back what Claude wrote (a <metadata> block and a <content> block).
 * The site checks run (no AI), then it opens in Review, where Approve publishes it.
 *
 * props: businesses, defaultBusiness, onClose
 */
export default function AddPost({ businesses, defaultBusiness, onClose }) {
  const options = businesses.filter(b => b.publish_mode === 'nextjs');
  const [biz, setBiz] = useState(options.some(b => b.slug === defaultBusiness) ? defaultBusiness : options[0]?.slug);
  const [brief, setBrief] = useState(null); // { slug, text } | { slug, error }
  const [copied, setCopied] = useState(false);
  const [source, setSource] = useState('');
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState('');

  // Load the brief as soon as a business is picked, so Copy is instant.
  useEffect(() => {
    if (!biz) return;
    let live = true;
    setBrief(null); setCopied(false);
    api(`/api/writing-brief?business=${encodeURIComponent(biz)}`)
      .then(r => { if (live) setBrief({ slug: biz, text: r.brief }); })
      .catch(err => { if (live) setBrief({ slug: biz, error: err.message }); });
    return () => { live = false; };
  }, [biz]);

  async function copy() {
    setError('');
    try {
      await navigator.clipboard.writeText(brief.text);
      setCopied(true);
    } catch {
      setError('The browser blocked copying. Click Copy Brief again.');
    }
  }

  const ready = /<metadata>[\s\S]*<\/metadata>/i.test(source) && /<content>[\s\S]*<\/content>/i.test(source);

  async function add() {
    setSaving(true); setError('');
    try {
      const { post } = await api('/api/posts/import', { method: 'POST', body: { business: biz, source } });
      window.location.href = `/review/${post.id}`;
    } catch (err) {
      setError(err.message);
      setSaving(false);
    }
  }

  const briefReady = brief && brief.slug === biz && brief.text;

  return (
    <div className="overlay" onMouseDown={e => { if (e.target === e.currentTarget && !saving) onClose(); }}>
      <div className="modal" role="dialog" aria-modal="true" aria-labelledby="ap-title">
        <div className="modal-head row-between">
          <h2 id="ap-title" style={{ fontSize: 20 }}>Write A Post</h2>
          <button className="btn btn-ghost btn-sm" onClick={onClose} aria-label="Close">Close</button>
        </div>
        <div className="modal-body stack" style={{ gap: 14 }}>
          <div className="grid grid-2" style={{ gap: 12, alignItems: 'end' }}>
            <div className="field">
              <span className="label">Business</span>
              <Select value={biz} onChange={setBiz} ariaLabel="Business"
                options={options.map(b => ({ value: b.slug, label: b.name }))} />
            </div>
            <button className={`btn ${copied ? '' : 'btn-primary'}`} disabled={!briefReady} onClick={copy}>
              {!brief ? <><span className="spin" /> Loading Brief</> : brief.error ? 'Brief Not Available' : copied ? 'Copied, Paste It Into Claude' : 'Copy Brief'}
            </button>
          </div>
          {brief?.error && <div className="notice notice-red">{brief.error}</div>}
          <div className="notice notice-em small">
            Paste the brief into Claude Code or claude.ai. It has the business facts, rules, the next topic and the format. Claude researches and writes, then paste its answer below.
          </div>
          <div className="field">
            <label className="label" htmlFor="ap-src">What Claude Wrote</label>
            <textarea id="ap-src" className="textarea" style={{ minHeight: 240, fontFamily: 'ui-monospace, Menlo, monospace', fontSize: 12.5 }}
              placeholder={'<metadata>{ ... }</metadata>\n<content> ... </content>'}
              value={source} onChange={e => setSource(e.target.value)} />
          </div>
          {error && <div className="notice notice-red">{error}</div>}
        </div>
        <div className="modal-foot">
          <button className="btn btn-primary" disabled={saving || !ready || !biz} onClick={add}>
            {saving ? <><span className="spin" /> Checking</> : 'Check And Open Review'}
          </button>
        </div>
      </div>
    </div>
  );
}
