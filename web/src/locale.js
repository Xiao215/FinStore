// Pure-JS locale & theme state (no JSX) so plain utility modules like api.js
// can be imported directly in Node tests as well as the React frontend.

export const LANG_KEY = 'finstore_lang';
export const THEME_KEY = 'finstore_theme';
export const LANGUAGES = [
  { key: 'en', label: 'English' },
  { key: 'zh', label: '简体中文' },
];
export const THEMES = ['system', 'light', 'dark'];

export const readLocal = (k) => {
  try { return typeof window !== 'undefined' ? window.localStorage.getItem(k) : null; } catch { return null; }
};
export const writeLocal = (k, v) => {
  try {
    if (typeof window === 'undefined') return;
    if (v == null) window.localStorage.removeItem(k);
    else window.localStorage.setItem(k, v);
  } catch { /* private window */ }
};

let currentLang = (() => {
  const saved = readLocal(LANG_KEY);
  return saved === 'zh' ? 'zh' : 'en';
})();

export const getLang = () => currentLang;
export const dateLocale = () => (currentLang === 'zh' ? 'zh-CN' : 'en-US');

export function applyLang(lang) {
  const next = lang === 'zh' ? 'zh' : 'en';
  currentLang = next;
  writeLocal(LANG_KEY, next);
  if (typeof document !== 'undefined') {
    document.documentElement.lang = next === 'zh' ? 'zh-CN' : 'en';
  }
  return next;
}

export function applyTheme(theme) {
  const next = THEMES.includes(theme) ? theme : 'system';
  writeLocal(THEME_KEY, next);
  if (typeof document !== 'undefined') {
    if (next === 'system') delete document.documentElement.dataset.theme;
    else document.documentElement.dataset.theme = next;
  }
  return next;
}

// Built-in Plaid top-level category translations used by api.js catLabel().
export const CATEGORY_ZH = {
  FOOD_AND_DRINK: '餐饮',
  RENT_AND_UTILITIES: '房租与水电',
  TRANSPORTATION: '交通出行',
  GENERAL_MERCHANDISE: '日常购物',
  ENTERTAINMENT: '休闲娱乐',
  TRAVEL: '旅行',
  PERSONAL_CARE: '个人护理',
  GENERAL_SERVICES: '生活服务',
  MEDICAL: '医疗健康',
  HOME_IMPROVEMENT: '家居家装',
  LOAN_PAYMENTS: '贷款还款',
  BANK_FEES: '银行费用',
  GOVERNMENT_AND_NON_PROFIT: '政务与公益',
  INCOME: '收入',
  TRANSFER_IN: '转入',
  TRANSFER_OUT: '转出',
  INVESTMENTS: '投资',
  OTHER: '其他',
};
