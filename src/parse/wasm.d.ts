// `with { type: "file" }` imports resolve to a path string (or an embedded $bunfs path in the binary).
declare module "@vscode/tree-sitter-wasm/wasm/*.wasm" {
  const path: string;
  export default path;
}
