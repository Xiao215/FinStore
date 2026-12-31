import React, { Suspense, lazy, useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { api, setServerToday } from './api.js';
import {
  IconHome, IconCalendar, IconList, IconTrend, IconTarget, IconUser, IconSearch, IconSync,
  IconEye, IconEyeOff, IconArrow, IconSpark, LogoMark,
} from './icons.jsx';
import CommandPalette, { usePaletteHotkey } from './palette.jsx';
import { resolveRoute, toUrl, fromUrl } from './routes.js';
import { ToastProvider } from './toast.jsx';
import { TxDrawerProvider } from './drawer.jsx';
import { fmtAgo, fmtDateShort, setPrivacyMode, Loading } from './ui.jsx';
import { NotificationBell, NotificationSettings } from './notifications.jsx';
import { useProfile, ProfilePrompt, fallbackFeatures } from './profile.jsx';
import { loadCategories } from './categories.jsx';
import { AiPanel } from './ai.jsx';
import { describeView } from './aicontext.js';

const Home = lazy(() => import('./pages/Home.jsx'));
const Month = lazy(() => import('./pages/Month.jsx'));
const Transactions = lazy(() => import('./pages/Transactions.jsx'));
const Wealth = lazy(() => import('./pages/Wealth.jsx'));
const Plan = lazy(() => import('./pages/Plan.jsx'));
const Accounts = lazy(() => import('./pages/Accounts.jsx'));
const Setup = lazy(() => import('./pages/Setup.jsx'));
const Login = lazy(() => import('./pages/Login.jsx'));

const PAGES = { Home, Month, Transactions, Wealth, Plan, Accounts };

// Five destinations, each answering one question: am I OK today (Home), where
// did it go (Month), show me the evidence (Transactions), am I getting richer
// (Wealth), what am I aiming at and what does the year ask of me (Plan). Nine pages organised by data type had
// the same question answered in three places; five organised by question fit
// in a phone's tab bar. Accounts & data — the plumbing — sits apart, on the
// account card, because configuring isn't looking at money.
const NAV = [
  { page: 'Home', icon: IconHome },
  { page: 'Month', icon: IconCalendar, label: 'Spending' },
  { page: 'Transactions', icon: IconList, short: 'Activity' },
  { page: 'Wealth', icon: IconTrend },
  { page: 'Plan', icon: IconTarget },
];

const DISMISS_KEY = 'finstore_setup_dismissed';
const PRIVACY_KEY = 'finstore_privacy';

const readLocal = (k) => { try { return window.localStorage.getItem(k); } catch { return null; } };
const writeLocal = (k, v) => { try { if (v == null) window.localStorage.removeItem(k); else window.localStorage.setItem(k, v); } catch { /* private window */ } };

// Sync lives in the sidebar now, with how fresh the numbers are beside it.
// Net-worth history only grows on days FinStore syncs, and a button hidden on
// Connections was a reason the history had gaps.
function SyncStatus({ status, onSynced, compact = false }) {
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState(null);
  const [, tick] = useState(0);
  useEffect(() => { const t = setInterval(() => tick((n) => n + 1), 60000); return () => clearInterval(t); }, []);
  const run = async () => {
    setBusy(true);
    setErr(null);
    try {
      const r = await api('/sync', { method: 'POST' });
      const failed = r.results?.filter((x) => !x.ok) || [];
      if (failed.length) setErr(`${failed.map((f) => f.institution).join(', ')} failed`);
      onSynced();
    } catch (e) {
      setErr(e.message);
    } finally {
      setBusy(false);
    }
  };
  // The oldest feed is what the numbers are as of; the newest sync says
  // nothing about the bank that stopped answering a week ago.
  const fresh = status.freshness;
  const behind = fresh?.linked && (fresh.stale || fresh.problems.some((p) => p.status !== 'retrying'));
  const label = busy ? 'Syncing…'
    : err ? 'Sync had errors'
    : behind && fresh.stale && fresh.dataAsOf ? `Data through ${fmtDateShort(fresh.dataAsOf)}`
    : behind ? 'Needs attention'
    // The phone header has room for "4h ago", not "Synced 4h ago"; the icon says the rest.
    : status.lastSync ? (compact ? fmtAgo(status.lastSync) : `Synced ${fmtAgo(status.lastSync)}`) : 'Sync now';
  return (
    <button className={`sync-btn${behind ? ' stale' : ''}${err ? ' failed' : ''}`} onClick={run} disabled={busy}
      title={err || (behind ? 'Some accounts have stopped syncing — sync now' : status.lastSync ? 'Sync now' : 'Nothing synced yet — sync now')}>
      <IconSync size={14} className={busy ? 'spin' : ''} />
      <span>{label}</span>
    </button>
  );
}

// One bell at a time: the sidebar's on wide screens, the header's on phones.
// Two mounted bells would poll twice and could announce the same item twice.
function usePhone() {
  const q = '(max-width: 760px)';
  const [phone, setPhone] = useState(() => window.matchMedia(q).matches);
  useEffect(() => {
    const m = window.matchMedia(q);
    const on = () => setPhone(m.matches);
    m.addEventListener('change', on);
    return () => m.removeEventListener('change', on);
  }, []);
  return phone;
}

// Where the app starts: the address it was opened at, except a bank sending
// the browser back from its own sign-in page, which has to land on Sources
// with its ?oauth_state_id untouched.
const oauthReturn = () => window.location.search.includes('oauth_state_id');
// An old address (/goals, /wealth?tab=tax) lands where that page lives now,
// and the address bar is rewritten to say so (no new history entry), so a
// reload or a bookmark starts from today's address.
function routeFromAddress() {
  const asked = fromUrl();
  const to = resolveRoute(asked) || asked;
  if (to.page !== asked.page || toUrl(to) !== toUrl(asked)) window.history.replaceState(null, '', toUrl(to));
  return to;
}
const initialRoute = () => (oauthReturn() ? { page: 'Accounts', params: { tab: 'sources' } } : routeFromAddress());

export default function App() {
  const [start] = useState(initialRoute);
  const [page, setPage] = useState(start.page);
  const [status, setStatus] = useState(null);
  const [refreshKey, setRefreshKey] = useState(0);
  // Cross-page links (a finding pointing at the payoff plan) hand over their
  // params here, and the target page consumes them once. navSeq says "a
  // navigation happened" even when the params are equal to last time.
  const [pageArgs, setPageArgs] = useState(start.params);
  const [navSeq, setNavSeq] = useState(0);
  const [currency, setCurrency] = useState(null);
  const [privacy, setPrivacy] = useState(() => readLocal(PRIVACY_KEY) === '1');
  const [setupDismissed, setSetupDismissed] = useState(() => !!readLocal(DISMISS_KEY));
  const [paletteOpen, setPaletteOpen] = useState(false);
  // The assistant: a panel on the right that keeps its conversation while
  // closed. `aiSeed` hands it a question from elsewhere (the search box).
  const [aiOpen, setAiOpen] = useState(false);
  const [aiSeed, setAiSeed] = useState(null);
  // The panel's latest question, so search can offer "Continue".
  const [aiThread, setAiThread] = useState(null);
  const openAi = useCallback((question) => {
    setPaletteOpen(false);
    if (question) setAiSeed((s) => ({ question, n: (s?.n || 0) + 1 }));
    setAiOpen(true);
  }, []);
  const closeAi = useCallback(() => setAiOpen(false), []);
  const routedOnce = useRef(false);
  const lastHome = useRef(null);
  // ⌘K is search.
  usePaletteHotkey(setPaletteOpen);
  // "/" opens the assistant whenever the keystroke isn't text
  // being typed somewhere and no other dialog (a transaction, a preview) is up.
  useEffect(() => {
    const onKey = (e) => {
      if (e.key !== '/' || e.metaKey || e.ctrlKey || e.altKey || e.defaultPrevented || paletteOpen) return;
      if (document.querySelector('[aria-modal="true"]:not(.ai-panel)')) return;
      const t = e.target;
      if (t instanceof HTMLElement && (t.isContentEditable || /^(INPUT|TEXTAREA|SELECT)$/.test(t.tagName))) return;
      e.preventDefault();
      openAi();
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [paletteOpen, openAi]);
  const phone = usePhone();

  // replace: change the address without a new history entry (a tab switch);
  // silent: leave the address alone (the OAuth return reads its query string);
  // keepScroll: stay where the page is scrolled.
  const go = useCallback((target, { replace = false, silent = false, keepScroll = false } = {}) => {
    const to = resolveRoute(target);
    if (!to) return;
    const params = to.params || {};
    if (!silent) {
      const url = toUrl({ page: to.page, params });
      if (url !== `${window.location.pathname}${window.location.search}`) {
        window.history[replace ? 'replaceState' : 'pushState']({ page: to.page }, '', url);
      }
    }
    setPageArgs(params);
    setNavSeq((n) => n + 1);
    setPage(to.page);
    if (!keepScroll) window.scrollTo({ top: 0 });
  }, []);

  // Back and Forward.
  useEffect(() => {
    const onPop = () => {
      const to = routeFromAddress();
      setPageArgs(to.params);
      setNavSeq((n) => n + 1);
      setPage(to.page);
    };
    window.addEventListener('popstate', onPop);
    return () => window.removeEventListener('popstate', onPop);
  }, []);

  const [statusError, setStatusError] = useState(null);
  const loadStatus = useCallback(() => api('/status').then((s) => {
    setServerToday(s.today);
      setStatus(s);
      setStatusError(null);
      // The home currency is the default; the sidebar switch is a view. A saved
      // preference that changed (or a first load) resets the view to it.
      const homeChanged = lastHome.current !== s.homeCurrency;
      lastHome.current = s.homeCurrency;
      setCurrency((cur) => (!homeChanged && cur && s.currencies?.includes(cur) ? cur : s.homeCurrency));
      if (!routedOnce.current) {
        // Real mode with nothing linked yet: start on the connect screen.
        if (!oauthReturn() && !s.demo && s.itemCount === 0) go({ page: 'Accounts', params: { tab: 'sources' } }, { replace: true });
      }
      routedOnce.current = true;
    }).catch((e) => setStatusError(e)), [go]);
  useEffect(() => { loadStatus(); }, [refreshKey, loadStatus]);

  useEffect(() => {
    setPrivacyMode(privacy);
    writeLocal(PRIVACY_KEY, privacy ? '1' : null);
  }, [privacy]);

  const dataChanged = useCallback(() => setRefreshKey((k) => k + 1), []);

  // The profile decides which modules show (features); categories feed every
  // picker and label. Both reload with everything else.
  const [profileData, setProfileData] = useProfile(refreshKey);
  useEffect(() => { loadCategories(); }, [refreshKey]);
  const baseFeatures = profileData ? profileData.features : fallbackFeatures(status);
  // One currency control for the whole app. status.currencies is what is held
  // now (open accounts counted in net worth); with one of them there is no
  // switch, no exchange-rate footer, and pages drop their "USD" prefixes —
  // every page reads features.multiCurrency, which is decided here.
  const fxHome = currency || status?.homeCurrency;
  const multiCurrency = !!baseFeatures.multiCurrency && (status?.currencies?.length || 0) > 1;
  const features = useMemo(() => (baseFeatures.multiCurrency === multiCurrency ? baseFeatures : { ...baseFeatures, multiCurrency }), [baseFeatures, multiCurrency]);
  const [fx, setFx] = useState(null);
  useEffect(() => {
    if (!multiCurrency || !fxHome) { setFx(null); return undefined; }
    let live = true;
    api(`/fx?to=${encodeURIComponent(fxHome)}`).then((r) => { if (live) setFx(r); }).catch(() => { if (live) setFx(null); });
    return () => { live = false; };
  }, [multiCurrency, fxHome, refreshKey]);

  // First run with no keys: show the setup wizard until configured or explicitly skipped.
  const showSetup = status?.demo && !setupDismissed;

  const explore = () => {
    writeLocal(DISMISS_KEY, '1');
    setSetupDismissed(true);
    go('Home');
  };
  const reopenSetup = () => {
    writeLocal(DISMISS_KEY, null);
    setSetupDismissed(false);
  };
  const configured = () => {
    writeLocal(DISMISS_KEY, '1');
    setSetupDismissed(true);
    routedOnce.current = false; // let the status effect route to Accounts
    setRefreshKey((k) => k + 1);
  };
  const navTo = (p) => { if (showSetup) explore(); go(p); };

  // Wait for status before painting anything — otherwise the dashboard flashes
  // for a frame before we know we're logged out. If it never comes, say so.
  if (!status) {
    if (!statusError) return null;
    return (
      <div className="boot-fail">
        <LogoMark size={28} />
        <h2>FinStore isn't answering</h2>
        <p>{statusError.status === 403 ? 'This device isn\'t allowed to use this FinStore.' : statusError.status ? `The server answered with an error (${statusError.message}).` : 'The server couldn\'t be reached. It may be restarting.'}</p>
        <button className="btn primary" onClick={() => { setStatusError(null); loadStatus(); }}>Try again</button>
      </div>
    );
  }

  // Logged out = keys removed, data kept. The app is a login screen and nothing
  // else: no nav, no data, until the same keys come back.
  if (status.loggedOut) {
    return (
      <ToastProvider>
        <Suspense fallback={<Loading />}>
          <Login publicUrl={status.deployment?.publicUrl} onLoggedIn={() => { setRefreshKey((k) => k + 1); go('Home'); }} />
        </Suspense>
      </ToastProvider>
    );
  }

  const Page = PAGES[page];
  const navIndex = showSetup ? -1 : NAV.findIndex((n) => n.page === page);
  const viewCurrency = (multiCurrency && currency) || status.homeCurrency || 'USD';
  // The person's own name for this FinStore (Settings → Preferences), in place
  // of "Production mode"; demo and sandbox data say so beside it.
  const label = status.label || 'FinStore';
  const dataBadge = status.demo ? 'demo data' : status.mode === 'sandbox' ? 'sandbox' : null;

  return (
    <ToastProvider>
      <TxDrawerProvider onNavigate={go} onDataChanged={dataChanged} refreshKey={refreshKey}>
        <div className="app">
          <nav className="sidebar" aria-label="Primary navigation">
            <div className="wordmark-row">
              <div className="wordmark"><LogoMark size={26} /><span>FinStore<i className="dot">.</i></span></div>
              {!phone && !showSetup && <NotificationBell onNavigate={go} />}
            </div>
            {/* One door for finding and asking. The palette is the fastest route
                to anything, and it is where a question starts: it hands the
                question to the assistant panel. Asking once hid in here, shown
                only with AI on, and nobody found it; now the label says so and
                the Ask row is always offered. "/" still opens the panel. */}
            <button className="search-btn" onClick={() => setPaletteOpen(true)}>
              <IconSearch size={15} />
              <span>Search or ask</span>
              <kbd>{/Mac|iP(hone|ad)/.test(navigator.platform) ? '⌘' : 'Ctrl '}K</kbd>
            </button>
            {/* One pill marks the current page and slides to the next one, so
                a move reads as a move rather than two items blinking. */}
            <div className="nav-list">
              <span className={`nav-pill${navIndex < 0 ? ' off' : ''}`} aria-hidden="true"
                style={{ transform: `translateY(${Math.max(0, navIndex) * 38}px)` }} />
              {NAV.map(({ page: p, icon: NavIcon, label: navLabel }) => (
                <button key={p} className={`nav-btn${page === p && !showSetup ? ' active' : ''}`} onClick={() => navTo(p)}
                  aria-current={page === p && !showSetup ? 'page' : undefined}>
                  <NavIcon size={16} /><span>{navLabel || p}</span>
                </button>
              ))}
            </div>

            {/* The dock: everything about the app rather than the money — how
                fresh the data is, hiding amounts, which currency, and the door
                to Accounts & data — in one card, apart from navigation. */}
            <div className="dock">
              <div className="dock-row">
                <SyncStatus status={status} onSynced={dataChanged} />
                <button className={`icon-btn privacy-btn${privacy ? ' on' : ''}`} onClick={() => setPrivacy((v) => !v)}
                  aria-pressed={privacy} aria-label={privacy ? 'Show amounts' : 'Hide amounts'} title={privacy ? 'Show amounts' : 'Hide amounts (for screen sharing)'}>
                  {privacy ? <IconEyeOff size={15} /> : <IconEye size={15} />}
                </button>
              </div>
              {multiCurrency && (
                <div className="seg cur-switch" title="Which currency the pages show — set the default under Accounts & data">
                  {status.currencies.map((c) => (
                    <button key={c} className={viewCurrency === c ? 'active' : ''} onClick={() => setCurrency(c)}>{c}</button>
                  ))}
                </div>
              )}
              <div className="dock-sep" />
              <button className={`account-btn${page === 'Accounts' && !showSetup ? ' active' : ''}`} onClick={() => navTo('Accounts')}>
                <span className="avatar"><IconUser size={15} /></span>
                <span>
                  <span className="acct-line">{label}{dataBadge && <span className="demo-badge">{dataBadge}</span>}</span>
                  <span className="acct-sub">Accounts &amp; data</span>
                </span>
              </button>
            </div>
            <div className="foot">
              {multiCurrency && fx && Object.entries(fx.rates).map(([c, r]) => (
                <div key={c} title={fx.date ? `Rate published ${fx.date}${fx.stale ? ' (could not refresh)' : ''}` : undefined}>
                  1 {c} ≈ {r >= 100 ? r.toFixed(0) : r.toFixed(r >= 1 ? 2 : 4)} {fx.to}
                </div>
              ))}
            </div>
          </nav>

          <main className="main">
            {/* Phones lose the sidebar, so sync, currency, privacy, ask, search and bell ride along up here. */}
            {phone && (
              <div className="mobile-top">
                <div className="wordmark"><LogoMark size={22} /><span>FinStore<i className="dot">.</i></span></div>
                <div className="row" style={{ gap: 2, flexWrap: 'nowrap' }}>
                  <SyncStatus status={status} onSynced={dataChanged} compact />
                  {multiCurrency && (
                    <button className="mobile-cur"
                      aria-label={`Currency ${viewCurrency}, switch currency`}
                      onClick={() => {
                        const list = status.currencies || [];
                        const next = list[(list.indexOf(viewCurrency) + 1) % list.length];
                        if (next) setCurrency(next);
                      }}>
                      {viewCurrency}
                    </button>
                  )}
                  <button className={`mobile-icon${privacy ? ' on' : ''}`}
                    aria-pressed={privacy} aria-label={privacy ? 'Show amounts' : 'Hide amounts'}
                    onClick={() => setPrivacy((v) => !v)}>
                    {privacy ? <IconEyeOff size={17} /> : <IconEye size={17} />}
                  </button>
                  <button className="mobile-icon" aria-label="Ask FinStore" onClick={() => openAi()}>
                    <IconSpark size={17} />
                  </button>
                  <button className="mobile-icon" aria-label="Search or ask" onClick={() => setPaletteOpen(true)}>
                    <IconSearch size={17} />
                  </button>
                  {!showSetup && <NotificationBell onNavigate={go} />}
                </div>
              </div>
            )}
            {showSetup ? (
              <Suspense fallback={<Loading />}>
                <Setup onConfigured={configured} onExplore={explore} publicUrl={status.deployment?.publicUrl} />
              </Suspense>
            ) : (
              <>
                {/* Not-real data is said once, slimly, above the page — the
                    page's own title is still the first thing that reads. */}
                {status?.demo && (
                  <div className="demo-strip" role="note">
                    <span className="dot" aria-hidden="true" />
                    <span><b>Demo data.</b> What FinStore looks like with accounts connected — nothing here is real.</span>
                    <button className="strip-act" onClick={reopenSetup}>Set up real accounts <IconArrow size={13} /></button>
                  </div>
                )}
                {status?.mode === 'sandbox' && !status?.demo && (
                  <div className="demo-strip" role="note">
                    <span className="dot" aria-hidden="true" />
                    <span><b>Sandbox playground.</b> Fake banks in their own database — your production data is untouched. Log out and back in with your production secret to return to it.</span>
                  </div>
                )}
                {/* key: a new page rises in; a tab or month change on the same
                    page does not replay the entrance. */}
                <div className="page-enter" key={page}>
                  <Suspense fallback={<Loading />}>
                    <Page
                      refreshKey={refreshKey}
                      status={status}
                      features={features}
                      profile={profileData ? profileData.profile : null}
                      currency={viewCurrency}
                      args={pageArgs}
                      navSeq={navSeq}
                      onNavigate={go}
                      onDataChanged={dataChanged}
                      slots={page === 'Accounts' ? { notifications: <NotificationSettings /> }
                        // "A few things about you" belongs on Home, under its
                        // title rather than above it.
                        : page === 'Home' ? {
                          prompt: (
                            <ProfilePrompt data={profileData} onSaved={(d) => { setProfileData(d); dataChanged(); }} onDismissed={setProfileData}
                              onEdit={() => go({ page: 'Accounts', params: { tab: 'preferences' } })} />
                          ),
                        } : undefined}
                    />
                  </Suspense>
                </div>
              </>
            )}
          </main>

          {/* Phones get the same destinations as a tab bar, plus Accounts —
              there's no account card to reach it from at this width. */}
          <nav className="tabbar" aria-label="Mobile navigation">
            {[...NAV, { page: 'Accounts', icon: IconUser, short: 'Accounts' }].map(({ page: p, icon: NavIcon, short, label: navLabel }) => (
              <button key={p} className={page === p && !showSetup ? 'active' : ''} onClick={() => navTo(p)}
                aria-current={page === p && !showSetup ? 'page' : undefined}>
                <NavIcon size={18} /><span>{short || navLabel || p}</span>
              </button>
            ))}
          </nav>

          <CommandPalette
            open={paletteOpen}
            onClose={() => setPaletteOpen(false)}
            onNavigate={(t) => { setPaletteOpen(false); navTo(t); }}
            onDataChanged={dataChanged}
            onAsk={openAi}
            thread={aiThread}
            status={status}
          />
          <AiPanel
            open={aiOpen}
            onClose={closeAi}
            seed={aiSeed}
            // What "this" means in a question: the view under the panel, read
            // from the address (tabs and months live there).
            context={showSetup ? null : describeView(fromUrl())}
            onNavigate={navTo}
            onThread={setAiThread}
          />
        </div>
      </TxDrawerProvider>
    </ToastProvider>
  );
}
