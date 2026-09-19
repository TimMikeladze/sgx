export interface User {
  id: number;
  name: string;
}

export interface LoginOpts {
  remember?: boolean;
}

export interface Session {
  token: string;
  user: User;
}

export type Role = "admin" | "member";

export enum Status {
  Active,
  Locked,
}
