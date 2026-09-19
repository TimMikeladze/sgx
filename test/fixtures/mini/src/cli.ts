import { login } from "./auth/login.ts";

export function main(argv: string[]): number {
  const name = argv[0] ?? "guest";
  const session = login({ id: 1, name });
  console.log(session.token);
  return 0;
}

if (import.meta.main) process.exit(main(process.argv.slice(2)));
