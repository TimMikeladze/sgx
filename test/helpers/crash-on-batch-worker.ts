/// <reference lib="webworker" />
// A parse worker that dies on its first batch.
export {};
declare const self: Worker;
self.onmessage = () => {
  throw new Error("crash on batch");
};
