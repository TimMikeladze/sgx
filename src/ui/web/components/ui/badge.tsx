import { cva, type VariantProps } from "class-variance-authority";
import type * as React from "react";
import { cn } from "@/lib/utils";

const badgeVariants = cva("inline-flex items-center gap-1.5 whitespace-nowrap font-mono", {
  variants: {
    variant: {
      /** Header chip: 1px line, radius 5, mono 12px muted. */
      chip: "rounded-[5px] border border-line bg-panel px-[7px] py-px text-[12px] text-mut",
      /** Handle pill: accent on accent tint, radius 4. */
      handle: "rounded-[4px] bg-accbg px-[5px] text-[11px] font-medium text-acc",
    },
  },
  defaultVariants: { variant: "chip" },
});

function Badge({ className, variant, ...props }: React.ComponentProps<"span"> & VariantProps<typeof badgeVariants>) {
  return <span data-slot="badge" className={cn(badgeVariants({ variant }), className)} {...props} />;
}

export { Badge, badgeVariants };
