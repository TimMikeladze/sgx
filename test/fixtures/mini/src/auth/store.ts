import type { Session } from "./types.ts";

/** In-memory session storage. */
export class SessionStore {
  private sessions = new Map<string, Session>();

  get(id: string): Session | undefined {
    return this.sessions.get(id);
  }

  set(session: Session): void {
    this.sessions.set(session.token, session);
  }

  clear(): void {
    this.sessions.clear();
  }
}

export const store = new SessionStore();
