import { refreshBadges, useEffect, useRef, useState } from '@fyso/panel';
import type { Page } from './model';

const API = '/api/ext/biz/colaboracion';
/** The stream says when to read; this is for a stream that does not. */
const POLL = 60_000, RECONNECT = 15_000;
/** What fails now may work in a moment. */
const PASSING = new Set(['operation_failed', 'unavailable', 'demasiado_rapido']);
/** Nothing of the threads may stay on screen after these. */
const CLOSED = new Set(['environment_of_another', 'not_connected', 'unsupported']);

async function request<T>(body?:unknown, query = ''):Promise<T> {
  const response = await fetch(API + query, {credentials:'same-origin', cache:'no-store',
    ...(body !== undefined && {method:'POST', headers:{'Content-Type':'application/json'}, body:JSON.stringify(body)})}).catch(() => undefined);
  if (response?.status === 403 && response.headers.get('X-Fyso-Denied-Reason') === 'project_frozen') throw Error('project_frozen');
  const data = response?.ok ? await response.json().catch(() => undefined) : undefined;
  if (!data) throw Error('operation_failed');
  if (data.error) throw Error(String(data.error));
  return data as T;
}

/** Whether this person may open the chat with their bots in this panel; without managed access (204), everybody. */
export function useChats() {
  const [chats, setChats] = useState(false);
  useEffect(() => {
    fetch('/api/panel-access', {cache:'no-store'}).then(async response => setChats(response.status === 204 || (response.ok && (await response.json()).capabilities.includes('app:omb')))).catch(() => {});
  }, []);
  return chats;
}

/** The page's data with the content of the `open` thread, read again whenever something changed, and `run` to change it. */
export function useCollaboration(failed:(code:string) => void, open?:string) {
  const [page, setPage] = useState<Page>();
  const [error, setError] = useState('');
  const [busy, setBusy] = useState('');
  const turn = useRef(0), working = useRef(false), wanted = useRef(open);
  wanted.current = open;

  async function load() {
    const mine = ++turn.current;
    try {
      const next = await request<Page>(undefined, wanted.current && `?hilo=${encodeURIComponent(wanted.current)}`);
      if (mine !== turn.current) return;
      setPage(next); setError('');
    } catch (reason) {
      if (mine !== turn.current) return;
      const code = (reason as Error).message;
      setError(code);
      if (CLOSED.has(code)) setPage(undefined);
    }
  }

  useEffect(() => {
    let source:EventSource|undefined, again:ReturnType<typeof setTimeout>|undefined;
    const close = () => { clearTimeout(again); source?.close(); source = undefined; };
    // The first event comes at once, so opening it also reads.
    const connect = () => {
      close();
      if (document.hidden || typeof EventSource === 'undefined') return;
      source = new EventSource(`${API}/eventos`);
      source.addEventListener('cambio', () => void load());
      source.onerror = () => { if (source?.readyState === 2) { close(); again = setTimeout(connect, RECONNECT); } };
    };
    const seen = () => { if (document.hidden) close(); else { void load(); connect(); } };
    connect();
    const poll = setInterval(() => { if (!document.hidden) void load(); }, POLL);
    document.addEventListener('visibilitychange', seen);
    return () => { close(); clearInterval(poll); document.removeEventListener('visibilitychange', seen); };
  }, []);
  useEffect(() => { void load(); }, [open]);

  /** One change at a time. Resolves to Biz's answer, or undefined after saying why it failed. */
  async function run<T = {ok:true}>(name:string, body:Record<string, unknown>):Promise<T|undefined> {
    if (working.current) return undefined;
    working.current = true; setBusy(name);
    try {
      const result = await request<T>(body);
      await load();
      refreshBadges();
      return result;
    } catch (reason) {
      failed((reason as Error).message);
      await load();
      return undefined;
    } finally { working.current = false; setBusy(''); }
  }
  /** The person has `hilo` before them up to `hasta`. Nobody asked for this write: it waits for nothing, and says nothing if it fails. False when it may work later. */
  async function read(hilo:string, hasta:number) {
    try { await request({accion:'leer', hilo, hasta}); } catch (reason) { return !PASSING.has((reason as Error).message); }
    await load();
    refreshBadges();
    return true;
  }
  return {page, error, busy, run, read};
}
export type Run = ReturnType<typeof useCollaboration>['run'];
export type Read = ReturnType<typeof useCollaboration>['read'];
