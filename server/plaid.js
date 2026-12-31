import './config.js';
import { Configuration, PlaidApi, PlaidEnvironments } from 'plaid';

// Mutable so /api/setup can reconfigure at runtime (first-run wizard) without a restart.
let state = { client: null, mode: 'demo' };

export function initPlaid({ clientId, secret, env } = {}) {
  const id = clientId ?? process.env.PLAID_CLIENT_ID;
  const sec = secret ?? process.env.PLAID_SECRET;
  const plaidEnv = env ?? process.env.PLAID_ENV ?? 'sandbox';
  if (!id || !sec) {
    state = { client: null, mode: 'demo' };
    return state;
  }
  if (!Object.hasOwn(PlaidEnvironments, plaidEnv)) {
    throw new Error(`Unknown PLAID_ENV "${plaidEnv}". Use sandbox or production.`);
  }
  state = {
    client: new PlaidApi(new Configuration({
      basePath: PlaidEnvironments[plaidEnv],
      baseOptions: {
        headers: { 'PLAID-CLIENT-ID': id, 'PLAID-SECRET': sec },
      },
    })),
    mode: plaidEnv,
  };
  return state;
}

export const getPlaid = () => state.client;
export const isDemo = () => !state.client;
export const plaidMode = () => state.mode;

initPlaid();

// Tests stand a fake client in for Plaid's (test/sync.test.mjs). Nothing in
// the app calls this.
export function useClientForTests(client, mode = 'sandbox') {
  state = { client, mode };
}
