// Which view a question to the assistant was asked from, as one short line
// ("Spending · October 2026"). It goes to the model with the question so "this
// month" or "here" has a referent, and shows as a chip the person can remove.
//
// Built only from fixed labels and a checked month: nothing from the address
// bar reaches the model as typed.

const PAGE = { Home: 'Home', Month: 'Spending', Transactions: 'Transactions', Wealth: 'Wealth', Plan: 'Plan', Accounts: 'Accounts & data' };
const TABS = {
  Month: { key: 'view', labels: { table: null, year: 'Year', review: 'Year in review', flow: 'Flow' } },
  Transactions: { key: 'tab', labels: { list: null, review: 'To review', rules: 'Rules' } },
  Wealth: { key: 'tab', labels: { networth: 'Net worth', investments: 'Investments', equity: 'Equity', debt: 'Debt' } },
  Plan: { key: 'tab', labels: { goals: 'Goals', room: 'Contribution room', tax: 'Tax' } },
};
const MONTHS = ['January', 'February', 'March', 'April', 'May', 'June', 'July', 'August', 'September', 'October', 'November', 'December'];

export function describeView({ page, params = {} } = {}) {
  const name = PAGE[page];
  if (!name) return null;
  const bits = [name];
  const tabs = TABS[page];
  const tab = tabs && Object.hasOwn(tabs.labels, params[tabs.key]) ? tabs.labels[params[tabs.key]] : null;
  if (tab) bits.push(tab);
  if (page === 'Wealth' && params.account) bits.push('one account');
  const m = /^(\d{4})-(\d{2})$/.exec(params.month || '');
  if (m && Number(m[2]) >= 1 && Number(m[2]) <= 12) bits.push(`${MONTHS[Number(m[2]) - 1]} ${m[1]}`);
  return bits.join(' · ');
}
