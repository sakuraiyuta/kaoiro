/** What the composer held when a 401 ended the session (issue 1927). It waits
 *  in sessionStorage, because an OAuth login leaves the page. */
const KEY = "kaoiro:kept-composer";

export interface KeptComposer {
  agentId: string;
  text: string;
  /** Files were attached. They cannot be kept, only mentioned. */
  attachments: boolean;
  /** Agents whose last instruction got no reply. */
  unconfirmed: string[];
}

/** Keeps nothing without a user: nobody could be shown to own it later. */
export function keepComposer(user: string | null | undefined, kept: KeptComposer | null): void {
  if (!user || kept === null) return;
  if (kept.text.trim() === "" && !kept.attachments && kept.unconfirmed.length === 0) return;
  try {
    sessionStorage.setItem(KEY, JSON.stringify({ ...kept, user }));
  } catch {
    // A full or refused storage loses the text; the login form must still show.
  }
}

/** Removes what was kept, and returns it only to the user it was kept for. */
export function takeComposer(user: string | null | undefined): KeptComposer | null {
  try {
    const raw = sessionStorage.getItem(KEY);
    sessionStorage.removeItem(KEY);
    if (raw === null || !user) return null;
    const { user: owner, ...kept } = JSON.parse(raw) as KeptComposer & { user: string };
    return owner === user && typeof kept.text === "string" ? kept : null;
  } catch {
    return null;
  }
}
