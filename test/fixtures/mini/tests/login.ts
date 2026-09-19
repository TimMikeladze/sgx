import { login, validate } from "../src/auth/login.ts";

export function testLogin(): void {
  const s = login({ id: 1, name: "Ada" });
  if (s.token !== "ada-short") throw new Error("token");
  if (!validate({ id: 1, name: "Ada" })) throw new Error("validate");
}
