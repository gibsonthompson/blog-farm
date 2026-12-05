'use client';
import { useEffect, useRef, useState } from 'react';

// Fetch JSON; a lapsed login sends the browser back to the login page.
export async function api(url, opts = {}) {
  const res = await fetch(url, {
    ...opts,
    headers: { 'Content-Type': 'application/json', ...(opts.headers || {}) },
    body: opts.body && typeof opts.body !== 'string' ? JSON.stringify(opts.body) : opts.body,
  });
  if (res.status === 401 && typeof window !== 'undefined') {
    window.location.href = `/login?next=${encodeURIComponent(window.location.pathname)}`;
    throw new Error('Not logged in');
  }
  const data = await res.json().catch(() => ({}));
  if (!res.ok && !data.blocked) throw new Error(data.error || `Request failed (${res.status})`);
  return data;
}

// Themed dropdown. options: [{ value, label, desc? }]
export function Select({ value, onChange, options, placeholder = 'Choose', ariaLabel, style }) {
  const [open, setOpen] = useState(false);
  const ref = useRef(null);
  useEffect(() => {
    if (!open) return;
    const close = (e) => { if (ref.current && !ref.current.contains(e.target)) setOpen(false); };
    const esc = (e) => { if (e.key === 'Escape') setOpen(false); };
    document.addEventListener('mousedown', close);
    document.addEventListener('keydown', esc);
    return () => { document.removeEventListener('mousedown', close); document.removeEventListener('keydown', esc); };
  }, [open]);
  const current = options.find(o => o.value === value);
  return (
    <div className="select" ref={ref} style={style}>
      <button type="button" className="select-btn" aria-label={ariaLabel} aria-expanded={open} onClick={() => setOpen(o => !o)}>
        <span style={{ overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>{current ? current.label : placeholder}</span>
        <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.4" aria-hidden="true"><path d="m6 9 6 6 6-6" /></svg>
      </button>
      {open && (
        <div className="select-menu" role="listbox">
          {options.map(o => (
            <button type="button" key={String(o.value)} role="option" aria-selected={o.value === value}
              className={`select-opt ${o.value === value ? 'on' : ''}`}
              onClick={() => { onChange(o.value); setOpen(false); }}>
              {o.label}
              {o.desc && <span className="opt-desc">{o.desc}</span>}
            </button>
          ))}
        </div>
      )}
    </div>
  );
}

// On / Off style choice. choices: [{ value, label }]
export function Seg({ value, onChange, choices }) {
  return (
    <div className="seg" role="group">
      {choices.map(c => (
        <button type="button" key={String(c.value)} className={`${value === c.value ? 'on' : ''} ${c.value === true ? 'yes' : ''}`} onClick={() => onChange(c.value)}>
          {c.label}
        </button>
      ))}
    </div>
  );
}

export function useToast() {
  const [msg, setMsg] = useState(null);
  useEffect(() => {
    if (!msg) return;
    const t = setTimeout(() => setMsg(null), 4200);
    return () => clearTimeout(t);
  }, [msg]);
  const node = msg ? <div className="toast" role="status">{msg}</div> : null;
  return [node, setMsg];
}

export function scoreClass(n) {
  if (n === null || n === undefined) return '';
  if (n >= 8) return 'good';
  if (n >= 6) return 'ok';
  return 'bad';
}

export function timeAgo(iso) {
  if (!iso) return '';
  const s = Math.max(1, Math.round((Date.now() - new Date(iso).getTime()) / 1000));
  if (s < 60) return 'just now';
  const m = Math.round(s / 60); if (m < 60) return `${m} min ago`;
  const h = Math.round(m / 60); if (h < 24) return `${h} hr ago`;
  const d = Math.round(h / 24); if (d < 30) return `${d} day${d === 1 ? '' : 's'} ago`;
  return new Date(iso).toLocaleDateString('en-US', { month: 'short', day: 'numeric', year: 'numeric' });
}

export const POST_TYPES = [
  { value: 'guide', label: 'Guide', desc: 'A clear answer to a topic' },
  { value: 'how-to', label: 'How-To', desc: 'Steps to get something done' },
  { value: 'comparison', label: 'Comparison', desc: 'Options side by side' },
  { value: 'cost-analysis', label: 'Cost Breakdown', desc: 'What it costs and why' },
  { value: 'industry', label: 'Industry Specific', desc: 'Written for one industry' },
  { value: 'statistics', label: 'Numbers And Data', desc: 'Sourced statistics explained' },
  { value: 'about', label: 'About The Company', desc: 'What it is, who it is for' },
];

export const STEP_NAMES = { 1: 'Writing', 2: 'Checking', 3: 'Fixing' };
