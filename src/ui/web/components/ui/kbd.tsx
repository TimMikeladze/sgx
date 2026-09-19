import type * as React from "react";
import { cn } from "@/lib/utils";

function Kbd({ className, ...props }: React.ComponentProps<"kbd">) {
  return <kbd data-slot="kbd" className={cn("rounded-[4px] border border-line bg-panel px-1 font-mono text-[10px] font-medium text-dim", className)} {...props} />;
}

export { Kbd };
