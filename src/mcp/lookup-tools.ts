import { z } from "zod";
import { lookupCandidates } from "../lookup/candidates.ts";
import { lookupMaterialize } from "../lookup/materialize.ts";
import type { ToolDef } from "./tools.ts";

const budget = z.number().int().min(1).max(50000);
const snapshot = z.object({ root: z.string().min(1), generation: z.string().min(1), epoch: z.number().int().min(0), sgx_version: z.string().min(1) });
const tool = <S extends z.ZodRawShape>(def: ToolDef<S>): ToolDef => def as unknown as ToolDef;
export const LOOKUP_TOOLS: ToolDef[] = [
  tool({
    name: "lookup_candidates", description: "Versioned code candidates for Jev selection. limit=0 refreshes provenance only.",
    shape: { query: z.string(), kind: z.enum(["symbol", "concept"]), limit: z.number().int().min(0).max(32), budget, expand: z.boolean() },
    async run(session, args) { const result = await lookupCandidates(session, args); return { text: JSON.stringify(result), structuredContent: { ...result } }; },
  }),
  tool({
    name: "lookup_materialize", description: "Return source at an expected repository snapshot, or an explicit stale result.",
    shape: { expected: snapshot, handle: z.string().min(1), budget },
    async run(session, args) { const result = await lookupMaterialize(session, args); return { text: JSON.stringify(result), structuredContent: { ...result } }; },
  }),
];
