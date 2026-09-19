import type * as React from "react";
import { cn } from "@/lib/utils";

function Input({ className, type, ...props }: React.ComponentProps<"input">) {
  return (
    <input
      type={type}
      data-slot="input"
      className={cn("h-7 w-full min-w-0 rounded-md border border-line bg-panel px-2 text-[13px] text-tx placeholder:text-dim", className)}
      {...props}
    />
  );
}

export { Input };
