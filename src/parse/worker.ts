/// <reference lib="webworker" />
// Worker entry: parses batches of files and posts back plain records.
// Listed as an entrypoint in scripts/build.ts so it runs inside the compiled binary.
import { parseFile } from "./parse.ts";
import type { ParseRequest, ParseResult } from "./types.ts";

export interface WorkerRequest {
  id: number;
  requests: ParseRequest[];
}
export interface WorkerResponse {
  id: number;
  results: ParseResult[];
}

declare const self: Worker;

self.onmessage = async (event: MessageEvent<WorkerRequest>) => {
  const { id, requests } = event.data;
  const results: ParseResult[] = [];
  for (const req of requests) results.push(await parseFile(req));
  self.postMessage({ id, results } satisfies WorkerResponse);
};
