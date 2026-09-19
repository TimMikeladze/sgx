import { store } from "./store.ts";
import { formatName } from "../util/format.ts";
import type { LoginOpts, Session, User } from "./types.ts";

/** Reject users without a name. */
export function validate(user: User): boolean {
  if (!user.name) return false;
  return user.id > 0;
}

/**
 * Log a user in and remember the session.
 */
export function login(user: User, opts: LoginOpts = {}): Session {
  if (!validate(user)) {
    throw new Error("invalid user");
  }
  const token = `${formatName(user.name)}-${opts.remember ? "long" : "short"}`;
  const session: Session = { token, user };
  store.set(session);
  return session;
}

export const logout = (token: string): void => {
  store.clear();
  void token;
};
