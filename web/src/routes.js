// Where things live, after nine pages became five.
//
// The old page names are still spoken all over the place — insight links built
// on the server, notifications stored last week, the palette — and every one of
// them has to keep landing somewhere sensible. Rather than chase each caller,
// navigation goes through this one translation: a link that says "Plan → debt"
// arrives at Wealth → Debt, and nothing that produced it needs to know the map
// was redrawn.

export const PAGE_NAMES = ['Home', 'Month', 'Transactions', 'Wealth', 'Plan', 'Accounts'];

const LEGACY = {
  Overview: () => ({ page: 'Home' }),
  Insights: () => ({ page: 'Home', params: { findings: true } }),
  Spending: () => ({ page: 'Month' }),
  Trends: () => ({ page: 'Wealth', params: { tab: 'networth' } }),
  Investments: () => ({ page: 'Wealth', params: { tab: 'investments' } }),
  Connections: () => ({ page: 'Accounts', params: { tab: 'sources' } }),
  Settings: () => ({ page: 'Accounts', params: { tab: 'data' } }),
  Goals: () => ({ page: 'Plan' }),
  // Plan was once a page of budgets, debt and room; it is a page again (goals,
  // room, tax). Only its old tabs still need sending elsewhere.
  Plan: (params) => {
    switch (params.tab) {
      case 'debt': return { page: 'Wealth', params: { tab: 'debt' } };
      case 'budgets': return { page: 'Month', params: { focus: 'budgets' } };
      default: return null;
    }
  },
  // Tax (the filing helper and contribution room) moved from Wealth to Plan.
  // Insight and checklist links built on the server still say Wealth → tax.
  Wealth: (params) => (params.tab === 'tax' ? { page: 'Plan', params: { tab: 'tax' } } : null),
};

// Plan's own tabs. Anything else (an old link, a typo) opens on goals.
export const PLAN_TABS = ['goals', 'room', 'tax'];

/** Any navigation target — a page name, or { page, params } — in today's terms. */
export function resolveRoute(target) {
  const page = typeof target === 'string' ? target : target?.page;
  const params = (typeof target === 'object' && target?.params) || {};
  const to = Object.hasOwn(LEGACY, page ?? '') ? LEGACY[page](params) : null;
  if (to) {
    // The legacy tab named the OLD page's tab; anything else (a month, a
    // category) still means what it meant.
    const { tab: _oldTab, ...rest } = params;
    return { page: to.page, params: { ...rest, ...(to.params || {}) } };
  }
  return PAGE_NAMES.includes(page) ? { page, params } : null;
}

// ---------- the address bar ----------
// Page and its parameters live in the URL, so a reload stays put, Back works,
// and a tab or month can be bookmarked. Paths are the page name in lower case
// (Home is "/"); parameters are the query string. Only plain values travel:
// true becomes "1" and false or empty is dropped.
const PATH_OF = Object.fromEntries(PAGE_NAMES.map((p) => [p, p === 'Home' ? '/' : `/${p.toLowerCase()}`]));
const PAGE_OF = Object.fromEntries(Object.entries(PATH_OF).map(([p, path]) => [path, p]));

export function toUrl({ page, params = {} }) {
  const q = new URLSearchParams();
  for (const [k, v] of Object.entries(params)) {
    if (v == null || v === false || v === '' || typeof v === 'object') continue;
    q.set(k, v === true ? '1' : String(v));
  }
  const qs = q.toString();
  return `${PATH_OF[page] || '/'}${qs ? `?${qs}` : ''}`;
}

export function fromUrl(loc = window.location) {
  const path = loc.pathname.replace(/\/+$/, '') || '/';
  // An old page's address (/goals, /plan) keeps its name so resolveRoute can
  // send it where that page lives now.
  const legacyName = Object.keys(LEGACY).find((k) => `/${k.toLowerCase()}` === path.toLowerCase());
  const page = PAGE_OF[path.toLowerCase()] || legacyName || 'Home';
  const params = {};
  for (const [k, v] of new URLSearchParams(loc.search)) params[k] = v;
  return { page, params };
}
