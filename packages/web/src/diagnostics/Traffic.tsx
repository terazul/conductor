import { useEffect, useMemo, useState } from 'react';
import type { TrafficHistory } from '@conductor/shared';
import { errorText } from '../lib/errors.js';
import { api } from '../lib/feed.js';
import { providerLabel } from '../lib/providers.js';
import './traffic.css';

const MINUTE = 60_000;
const time = new Intl.DateTimeFormat(undefined, { hour: 'numeric', minute: '2-digit' });
const count = new Intl.NumberFormat();
const providerName = (id: string) => id === 'unknown' ? 'Unknown provider' : providerLabel(id);

const tokens = [
  { key: 'input', label: 'Input tokens', color: 'var(--you)' },
  { key: 'output', label: 'Output tokens', color: 'var(--live)' },
] as const;
const signals = [
  { key: 'reports', label: 'Usage reports', color: 'var(--idle)' },
  { key: 'retries', label: 'Retry events', color: 'var(--fail)' },
] as const;
const activity = [
  { key: 'messages', label: 'Messages', color: 'var(--you)' },
  { key: 'replies', label: 'Reply events', color: 'var(--live)' },
  { key: 'tools', label: 'Tool starts', color: 'var(--idle)' },
  { key: 'requests', label: 'Requests', color: 'var(--need)' },
] as const;

const series = [...tokens, ...signals, ...activity];
type Series = (typeof series)[number];
type Bucket = Record<Series['key'], number>;

function bucketsFor(history: TrafficHistory, provider: string): Bucket[] {
  const buckets = Array.from({ length: (history.end - history.start) / MINUTE }, (): Bucket => ({
    input: 0, output: 0, reports: 0, retries: 0, messages: 0, replies: 0, tools: 0, requests: 0,
  }));
  for (const point of history.points) {
    if (provider && point.provider !== null && point.provider !== provider) continue;
    const bucket = buckets[(point.minute - history.start) / MINUTE];
    if (bucket) for (const { key } of series) bucket[key] += point[key];
  }
  return buckets;
}

export function Traffic({ fixture }: { fixture: boolean }) {
  const [history, setHistory] = useState<TrafficHistory | null>(null);
  const [note, setNote] = useState<string | null>(null);
  const [provider, setProvider] = useState('');
  const [selected, setSelected] = useState<number | null>(null);

  useEffect(() => {
    if (fixture) return;
    let mounted = true;
    let timer: ReturnType<typeof setTimeout>;
    async function load() {
      try {
        const data = await api<TrafficHistory>('/api/diagnostics/traffic');
        if (mounted) {
          setHistory(data);
          setNote(null);
        }
      } catch (err) {
        if (mounted) setNote(errorText(err));
      } finally {
        if (mounted) timer = setTimeout(() => void load(), 10_000);
      }
    }
    void load();
    return () => {
      mounted = false;
      clearTimeout(timer);
    };
  }, [fixture]);

  const providers = useMemo(
    () => [...new Set(history?.points.flatMap((p) => p.provider === null ? [] : [p.provider]))].sort(),
    [history],
  );
  const filter = providers.includes(provider) ? provider : '';
  const buckets = useMemo(() => history ? bucketsFor(history, filter) : [], [history, filter]);

  if (fixture) return <p className="diag-traffic-note">Traffic history is available when connected to the daemon.</p>;
  if (!history) return <p className="diag-traffic-note" role="status">{note ?? 'Loading traffic history…'}</p>;

  const last = history.end - MINUTE;
  const active = selected === null ? last : Math.min(last, Math.max(history.start, selected));
  const activeIndex = (active - history.start) / MINUTE;
  return (
    <div className="diag-traffic">
      <div className="diag-traffic-controls">
        <span>Last 60 minutes · all projects</span>
        <label>Provider{' '}
          <select className="ui-select" value={filter} onChange={(event) => setProvider(event.target.value)}>
            <option value="">All providers</option>
            {providers.map((id) => <option key={id} value={id}>{providerName(id)}</option>)}
          </select>
        </label>
      </div>
      {note && <p role="status" className="diag-traffic-note">Refresh failed. Showing the last available data. {note}</p>}
      <Plot title="Provider tokens" series={tokens} buckets={buckets} active={activeIndex} />
      <Plot title="Provider reports and retries" series={signals} buckets={buckets} active={activeIndex} />
      <Plot title="Conductor activity" series={activity} buckets={buckets} active={activeIndex} />
      <div className="diag-traffic-times">
        {[history.start, history.start + 30 * MINUTE, last].map((minute) => <span key={minute}>{time.format(minute)}</span>)}
      </div>
      <label className="diag-traffic-controls">
        Inspect minute · {time.format(active)}
        <input
          type="range"
          min={0}
          max={buckets.length - 1}
          value={activeIndex}
          aria-valuetext={time.format(active)}
          onChange={(event) => {
            const minute = history.start + event.target.valueAsNumber * MINUTE;
            setSelected(minute === last ? null : minute);
          }}
        />
      </label>
      <p className="diag-traffic-note">Tokens are recorded when providers report usage. Earlier events may only show a usage report.</p>
    </div>
  );
}

function Plot({ title, series, buckets, active }: {
  title: string;
  series: readonly Series[];
  buckets: Bucket[];
  active: number;
}) {
  const peak = Math.max(0, ...buckets.map((bucket) => series.reduce((total, { key }) => total + bucket[key], 0)));
  return (
    <div className="diag-traffic-plot">
      <div className="diag-traffic-controls">
        <h3>{title} <small className="diag-traffic-note">· peak {count.format(peak)}</small></h3>
        <div className="diag-traffic-legend">
          {series.map(({ key, label, color }) => (
            <span key={key}><i style={{ background: color }} />{label} <b>{count.format(buckets[active]?.[key] ?? 0)}</b></span>
          ))}
        </div>
      </div>
      <div className="diag-traffic-bars" aria-hidden="true">
        {buckets.map((bucket, i) => (
          <div key={i} className="diag-traffic-minute" data-active={i === active}>
            {series.map(({ key, color }) => bucket[key] > 0 && (
              <span key={key} style={{ height: `${100 * bucket[key] / peak}%`, background: color }} />
            ))}
          </div>
        ))}
      </div>
    </div>
  );
}
