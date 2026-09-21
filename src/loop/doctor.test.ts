import { expect, test } from "bun:test";
import { takesWorker, type DoctorReport } from "./doctor.ts";
import { renderDoctor } from "./render.ts";

test("a provider takes a worker only with workspace mode and all three permissions", () => {
  expect(takesWorker({ modes: ["workspace"], permissions: ["read", "write", "shell"] })).toBe(true);
  // fx grants read, write and shell together or not at all; anything less cannot edit and verify.
  expect(takesWorker({ modes: ["workspace"], permissions: ["read", "write"] })).toBe(false);
  expect(takesWorker({ modes: ["prompt"], permissions: ["read", "write", "shell"] })).toBe(false);
});

test("the report says what is ready, what a worker would run on, and what it has cost", () => {
  const report: DoctorReport = {
    providers: [
      { id: "fx", status: "ready", version: "0.0.10", billing: "unreported", detail: "authenticated fx CLI", efforts: [], maxParallel: 2, worker: true },
      { id: "codex", status: "logged-out", version: null, billing: "unreported", detail: "run `codex login`", efforts: ["low", "high"], maxParallel: 4, worker: true },
    ],
    chosen: { provider: "fx", model: "big", effort: null },
    rejections: [],
    spend: {
      runs: 3, accepted: 1,
      reported: { runs: 1, usd: 0.42 },
      subscription: 1,
      unreported: 1,
      byProvider: [{ provider: "fx", runs: 2, accepted: 1, usd: null, modes: ["unreported"] }],
    },
  };
  const text = renderDoctor(report);
  expect(text).toContain("fx");
  expect(text).toContain("v0.0.10");
  expect(text).toContain("no effort levels");
  expect(text).toContain("run `codex login`");
  expect(text).toContain("$0.4200");
  // The buckets stay apart, and fx is never given a price it did not report.
  expect(text).toContain("1 on a subscription · 1 unreported");
  expect(text).toContain("no price reported");
});
