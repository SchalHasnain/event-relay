import { type FormEvent, StrictMode, useCallback, useEffect, useState } from 'react';
import { createRoot } from 'react-dom/client';
import './style.css';

type Status = 'pending' | 'sending' | 'delivered' | 'dead';
type Stats = Record<Status, number> & { deliveredLastMinute: number };
type Delivery = { id: string; type: string; url: string; status: Status; attempts: number; lastStatus: number | null; lastError: string | null; createdAt: string };

function useLive(key: string) {
  const [stats, setStats] = useState<Stats | null>(null);
  const [state, setState] = useState<'connecting' | 'live' | 'refused'>('connecting');
  useEffect(() => {
    let ws: WebSocket, retry: ReturnType<typeof setTimeout>, closed = false;
    const connect = () => {
      ws = new WebSocket(`${location.protocol === 'https:' ? 'wss' : 'ws'}://${location.host}/live`);
      ws.onopen = () => ws.send(JSON.stringify({ event: 'subscribe', data: { key } }));
      ws.onmessage = (m) => { setState('live'); setStats(JSON.parse(m.data).data); };
      ws.onclose = (e) => {
        if (closed) return;
        if (e.code === 4401) return setState('refused');
        setState('connecting');
        retry = setTimeout(connect, 2000);
      };
    };
    connect();
    return () => { closed = true; clearTimeout(retry); ws.close(); };
  }, [key]);
  return { stats, state };
}

function Dashboard({ apiKey, leave }: { apiKey: string; leave: () => void }) {
  const { stats, state } = useLive(apiKey);
  const [filter, setFilter] = useState<Status | ''>('');
  const [rows, setRows] = useState<Delivery[]>([]);
  const [error, setError] = useState('');
  const call = useCallback(async (path: string, method = 'GET') => {
    const res = await fetch(path, { method, headers: { authorization: `Bearer ${apiKey}` } });
    if (!res.ok) throw new Error((await res.json()).message ?? res.statusText);
    return res.json();
  }, [apiKey]);
  const load = useCallback(() => call(`/v1/deliveries?limit=50${filter && `&status=${filter}`}`).then((r) => { setRows(r); setError(''); }, (e: Error) => setError(e.message)), [call, filter]);
  useEffect(() => { void load(); const t = setInterval(load, 3000); return () => clearInterval(t); }, [load]);
  const replay = (id: string) => call(`/v1/deliveries/${id}/replay`, 'POST').then(load, (e: Error) => setError(e.message));

  if (state === 'refused') return <p role="alert">That key was not accepted. <button onClick={leave}>Try another</button></p>;
  return <>
    <header><h1>event-relay</h1><span className={`dot ${state}`}>{state === 'live' ? 'Live' : 'Connecting…'}</span><button onClick={leave}>Change key</button></header>
    <section className="tiles">
      {(['pending', 'sending', 'delivered', 'dead'] as const).map((s) =>
        <button key={s} aria-pressed={filter === s} onClick={() => setFilter(filter === s ? '' : s)} className={s}><b>{stats?.[s].toLocaleString() ?? '–'}</b>{s}</button>)}
      <div><b>{stats?.deliveredLastMinute.toLocaleString() ?? '–'}</b>in the last minute</div>
    </section>
    {error && <p role="alert">{error}</p>}
    <div className="scroll"><table>
      <thead><tr><th>Event</th><th>Endpoint</th><th>Status</th><th>Attempts</th><th>Last result</th><th>Created</th><th /></tr></thead>
      <tbody>{rows.map((d) => <tr key={d.id}>
        <td>{d.type}</td><td className="url">{d.url}</td><td><span className={`tag ${d.status}`}>{d.status}</span></td><td>{d.attempts}</td>
        <td>{d.lastError ?? d.lastStatus ?? '–'}</td><td>{new Date(d.createdAt).toLocaleTimeString()}</td>
        <td>{d.status === 'dead' && <button onClick={() => replay(d.id)}>Replay</button>}</td></tr>)}</tbody>
    </table></div>
    {!rows.length && !error && <p className="empty">No deliveries{filter && ` with status “${filter}”`} yet.</p>}
  </>;
}

function App() {
  const [key, setKey] = useState('');
  const submit = (e: FormEvent<HTMLFormElement>) => { e.preventDefault(); setKey(String(new FormData(e.currentTarget).get('key')).trim()); };
  return <main>{key ? <Dashboard apiKey={key} leave={() => setKey('')} /> :
    <form onSubmit={submit}><h1>event-relay</h1><label>API key<input name="key" type="password" autoComplete="off" required placeholder="er_…" /></label><button>Open dashboard</button></form>}</main>;
}
createRoot(document.getElementById('root')!).render(<StrictMode><App /></StrictMode>);
