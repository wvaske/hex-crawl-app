import { create } from 'zustand';
import { fetchAccount, type Account } from '../api.js';

/**
 * The optional login this browser is signed in with. Separate from the
 * session store on purpose: a login is instance-wide, a session is one table.
 */
interface AccountStore {
  account: Account | null;
  /** False until the first probe returns, so callers can avoid a flash. */
  loaded: boolean;
  set(account: Account | null): void;
  refresh(): Promise<void>;
}

export const useAccount = create<AccountStore>((set) => ({
  account: null,
  loaded: false,
  set: (account) => set({ account, loaded: true }),
  refresh: async () => set({ account: await fetchAccount(), loaded: true }),
}));
