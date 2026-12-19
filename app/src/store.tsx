import { createContext, useCallback, useContext, useEffect, useMemo, useRef, useState } from 'react';
import type { ReactNode } from 'react';
import type { AppState, Session } from './api.ts';
import { ApiError, getSession, getState, setUploadConversion, type StarterBucket } from './api.ts';
import { t } from './i18n.ts';
import { PaywallModal } from './components/Paywall.tsx';
import { createHistoryIndex } from './history-index.ts';

interface Ctx {
  state: AppState | null;
  /** Accounts mode: who is signed in; null while unknown. */
  session: Session | null;
  /** Accounts mode without a signed-in account: the landing page shows instead of the site. */
  signedOut: boolean;
  error: string | null;
  refresh: () => Promise<void>;
  /** Runs a mutation, refreshes state and reports errors as a toast. */
  act: <T>(fn: () => Promise<T>, okMessage?: string) => Promise<T | undefined>;
  /** Like `act`, but says how it ended: a page keeps its draft when the server refuses it (409 and friends). */
  actResult: <T>(fn: () => Promise<T>, okMessage?: string) => Promise<ActResult<T>>;
  toast: (msg: string, bad?: boolean, href?: string) => void;
  /** Opens the Capsula Pro prompt (any 402 with `paywall` from `act` opens it too). */
  showPaywall: (bucket?: StarterBucket) => void;
}

export type ActResult<T> = { ok: true; value: T } | { ok: false; status?: number; error: string };

const AppCtx = createContext<Ctx | null>(null);

export function AppProvider({ children }: { children: ReactNode }) {
  const [state, setState] = useState<AppState | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [session, setSession] = useState<Session | null>(null);
  const [signedOut, setSignedOut] = useState(false);
  const [toastMsg, setToast] = useState<{ msg: string; bad: boolean; href?: string } | null>(null);
  // The Capsula Pro prompt: open, and which bucket of the free setup ran out (none once the setup is over).
  const [paywall, setPaywall] = useState<{ bucket?: StarterBucket } | null>(null);
  const showPaywall = useCallback((bucket?: StarterBucket) => setPaywall({ bucket }), []);
  const timer = useRef<number | undefined>(undefined);
  // Accounts mode: the allowances in the session change as work is queued and finishes.
  const accounts = useRef(false);

  const toast = useCallback((msg: string, bad = false, href?: string) => {
    setToast({ msg, bad, href });
    window.clearTimeout(timer.current);
    timer.current = window.setTimeout(() => setToast(null), bad || href ? 6000 : 2600);
  }, []);

  // Only the newest refresh lands: an older answer arriving late never rolls the page back.
  const refreshSeq = useRef(0);
  const refresh = useCallback(async () => {
    const seq = ++refreshSeq.current;
    try {
      const [next, s] = await Promise.all([getState(), accounts.current ? getSession().catch(() => null) : null]);
      if (seq !== refreshSeq.current) return;
      setState(next);
      if (s) setSession(s);
      setError(null);
      setSignedOut(false);
    } catch (e) {
      if (seq !== refreshSeq.current) return;
      if (e instanceof ApiError && e.status === 401) setSignedOut(true);
      else setError((e as Error).message);
    }
  }, []);
  useEffect(() => {
    void getSession().then((s) => { accounts.current = s.mode === 'accounts'; setUploadConversion(accounts.current); setSession(s); }).catch(() => setSession({ mode: 'local', user: null }));
  }, []);

  const actResult = useCallback(
    async <T,>(fn: () => Promise<T>, okMessage?: string): Promise<ActResult<T>> => {
      try {
        const value = await fn();
        await refresh();
        if (okMessage) toast(okMessage);
        return { ok: true, value };
      } catch (e) {
        const status = e instanceof ApiError ? e.status : undefined;
        // A gated request of a `free` account: the calm Capsula Pro prompt instead of an error.
        if (e instanceof ApiError && e.status === 402 && e.paywall) {
          setPaywall({ bucket: e.bucket });
          await refresh();
          return { ok: false, status, error: '' };
        }
        if (status === 409 || status === 429) await refresh();
        toast((e as Error).message, true);
        return { ok: false, status, error: (e as Error).message };
      }
    },
    [refresh, toast],
  );
  const act = useCallback(async <T,>(fn: () => Promise<T>, okMessage?: string) => {
    const r = await actResult(fn, okMessage);
    return r.ok ? r.value : undefined;
  }, [actResult]);

  useEffect(() => {
    void refresh();
    const onFocus = () => void refresh();
    window.addEventListener('focus', onFocus);
    return () => window.removeEventListener('focus', onFocus);
  }, [refresh]);

  // Queued work counts too: between two chained jobs (photo → item picture → advisor) nothing runs for a moment.
  // Try-ons are left out: they can wait for the owner for a long time.
  // While the budget is paused queued work cannot start: the page looks again now and then, not every few seconds.
  const paused = Boolean(session?.quota?.paused);
  const running = Boolean(state?.runner.running || state?.db.jobs.some((j) => j.state === 'running'));
  // A photo burst being read, and the try-ons its review queued, keep the process bar current too.
  const reviewTryons = new Set((state?.db.uploadBatches ?? []).filter((b) => b.status === 'applied' && !b.tryonNotifDismissedAt).flatMap((b) => b.appliedTryonJobIds ?? []));
  const busy = running || Boolean(state?.db.jobs.some((j) => j.state === 'queued' && (j.kind !== 'tryon' || reviewTryons.has(j.id))))
    || Boolean(state?.db.uploadBatches?.some((b) => b.status === 'processing'));
  const every = busy && paused && !running ? 30_000 : 2500;
  // Serialize polling so slow responses (>2.5s) are never discarded by an overlapping interval tick.
  useEffect(() => {
    if (!busy) return;
    let alive = true;
    let id: number | undefined;
    const step = async () => {
      await refresh();
      if (alive) id = window.setTimeout(() => void step(), every);
    };
    id = window.setTimeout(() => void step(), every);
    return () => {
      alive = false;
      window.clearTimeout(id);
    };
  }, [busy, every, refresh]);

  // Where an uploaded photo went (criterion 7): said once, as a toast with a link, when its recognition finishes.
  const uploads = useRef(new Set<string>());
  useEffect(() => {
    if (!state) return;
    const notes: string[] = [];
    let href: string | undefined;
    let bad = false;
    for (const j of state.db.jobs) {
      // A search for new looks says how it went, with a link to «Нові» (owner, 19.11).
      if (j.kind === 'discover') {
        if (j.state === 'queued' || j.state === 'running') uploads.current.add(j.id);
        else if (uploads.current.delete(j.id)) {
          notes.push(t(j.stateNote ?? 'Пошук завершено'));
          href ??= '/capsules?tab=new';
          bad ||= j.state === 'error';
        }
        continue;
      }
      // A photo of a review burst speaks through the process bar and its review page instead.
      if (j.kind !== 'intake' || j.uploadBatchId) continue;
      if (j.state === 'queued' || j.state === 'running') uploads.current.add(j.id);
      else if (uploads.current.delete(j.id)) {
        const created = (j.createdItemIds ?? []).map((id) => state.db.items.find((i) => i.id === id)?.title).filter(Boolean);
        const rest = (j.stateNote ?? '').split(' · ').filter((x) => x && !(created.length && x.startsWith('нових речей')));
        const parts = [...(created.length ? [`${created.length === 1 ? t('нова річ') : t('нові речі')}: ${created.map((x) => `«${x}»`).join(', ')}`] : []), ...rest.map((x) => t(x))];
        if (parts.length) notes.push(parts.join(' · '));
        href ??= [...(j.createdItemIds ?? []), ...(j.attachedItemIds ?? [])].map((id) => `/wardrobe/${id}`)[0];
        bad ||= j.state === 'error';
      }
    }
    if (notes.length) {
      const msg = notes.join(' · ');
      toast(href === '/capsules?tab=new' ? msg : `${t('Фото')}: ${msg}`, bad, href);
    }
  }, [state, toast]);

  const value = useMemo(() => ({ state, session, signedOut, error, refresh, act, actResult, toast, showPaywall }), [state, session, signedOut, error, refresh, act, actResult, toast, showPaywall]);
  return (
    <AppCtx.Provider value={value}>
      {children}
      {paywall && <PaywallModal bucket={paywall.bucket} finished={Boolean(session?.paywallRequired)} onClose={() => setPaywall(null)} onWardrobe={() => { setPaywall(null); go('/wardrobe'); }} />}
      {toastMsg && (toastMsg.href
        ? <a className={`toast${toastMsg.bad ? ' bad' : ''}`} role="status" href={toastMsg.href}>{toastMsg.msg}</a>
        : <div className={`toast${toastMsg.bad ? ' bad' : ''}`} role="status">{toastMsg.msg}</div>)}
    </AppCtx.Provider>
  );
}

export function useApp() {
  const ctx = useContext(AppCtx);
  if (!ctx) throw new Error('useApp outside provider');
  return ctx;
}

export function useDb() {
  const { state } = useApp();
  return state!.db;
}

const ROUTE_EVENT = 'capsula:route';

/**
 * Unsaved work on a page (a capsule set being edited): leaving it asks first, for in-app links, the browser's
 * back and forward, and closing the tab.
 */
let leaveGuard: (() => boolean) | null = null;
let shownUrl = window.location.pathname + window.location.search;
const LEAVE_QUESTION = 'Зміни складу не збережено. Вийти без збереження?';
const mayLeave = () => !leaveGuard || leaveGuard();

/** Each history entry carries its position, so a refused back or forward keeps the entries ahead. */
const entries = createHistoryIndex(window.history);

export function useLeaveGuard(dirty: boolean) {
  useEffect(() => {
    if (!dirty) return;
    const guard = () => window.confirm(t(LEAVE_QUESTION));
    leaveGuard = guard;
    const onUnload = (e: BeforeUnloadEvent) => {
      e.preventDefault();
      e.returnValue = '';
    };
    window.addEventListener('beforeunload', onUnload);
    return () => {
      if (leaveGuard === guard) leaveGuard = null;
      window.removeEventListener('beforeunload', onUnload);
    };
  }, [dirty]);
}

// Registered before any page listens: a refused back/forward puts the address back and stops the route change.
window.addEventListener('popstate', (e) => {
  const next = window.location.pathname + window.location.search;
  const outcome = entries.pop(e.state, next === shownUrl, mayLeave, shownUrl);
  if (outcome === 'ignored' || outcome === 'refused') e.stopImmediatePropagation();
  else if (outcome === 'moved') shownUrl = next;
});

/**
 * Clean addresses (/capsules/C-1, /looks/L-1). Old #/ links still work: they
 * are rewritten to the clean address on arrival.
 */
function currentRoute() {
  const h = window.location.hash;
  if (h.startsWith('#/')) window.history.replaceState(window.history.state, '', h.slice(1));
  const p = window.location.pathname + window.location.search;
  return p === '/' ? '/home' : p;
}

export function useRoute() {
  const [route, setRoute] = useState(currentRoute);
  useEffect(() => {
    const on = () => setRoute(currentRoute());
    window.addEventListener('popstate', on);
    window.addEventListener('hashchange', on);
    window.addEventListener(ROUTE_EVENT, on);
    return () => {
      window.removeEventListener('popstate', on);
      window.removeEventListener('hashchange', on);
      window.removeEventListener(ROUTE_EVENT, on);
    };
  }, []);
  const [pathPart, query = ''] = route.split('?');
  return { parts: pathPart.split('/').filter(Boolean), query: new URLSearchParams(query) };
}

export function go(path: string, replace = false, keepScroll = false) {
  const to = path.startsWith('#') ? path.slice(1) : path;
  const from = window.location.pathname;
  if (to === from + window.location.search) return;
  if (!mayLeave()) return;
  if (replace) entries.replace(to);
  else entries.push(to);
  shownUrl = window.location.pathname + window.location.search;
  if (!keepScroll && to.split('?')[0] !== from) window.scrollTo(0, 0);
  window.dispatchEvent(new Event(ROUTE_EVENT));
}

// In-app links navigate without reloading; files, the API and new tabs are left alone.
document.addEventListener('click', (e) => {
  if (e.defaultPrevented || e.button !== 0 || e.metaKey || e.ctrlKey || e.shiftKey || e.altKey) return;
  const a = (e.target as Element | null)?.closest?.('a');
  if (!a || a.target || a.hasAttribute('download')) return;
  const href = a.getAttribute('href') ?? '';
  if (!(href.startsWith('#/') || (href.startsWith('/') && !href.startsWith('//') && !/^\/(api|media|thumb|assets)\//.test(href)))) return;
  e.preventDefault();
  go(href);
});
