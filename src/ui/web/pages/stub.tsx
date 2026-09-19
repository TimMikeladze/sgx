import { Link } from "@tanstack/react-router";
import type { ReactNode } from "react";
import { Panel } from "@/components/bits";

/** Placeholder body for screens built by later tasks (symbol and file: T11; modules, hotspots, context: T12). */
export function Stub({ title, sub, children }: { title: string; sub: string; children?: ReactNode }) {
  return (
    <main className="flex flex-col gap-3.5 px-5 pb-8 pt-4 max-[760px]:p-3">
      <Panel title={title} sub={sub}>
        <div className="space-y-2 px-3 py-6 text-[12px] text-mut">
          {children ?? <p>This screen is coming next.</p>}
          <p>
            <Link to="/search" search={{ q: "" }} className="text-acc hover:underline">
              Search for a symbol
            </Link>{" "}
            or go back to the{" "}
            <Link to="/" className="text-acc hover:underline">
              overview
            </Link>
            .
          </p>
        </div>
      </Panel>
    </main>
  );
}
