export type FlavorId = "react" | "nextjs" | "vite" | "svelte" | "sveltekit" | "fastapi" | "graphql" | "htmx";

export type FlavorEvidenceKind = "dependency" | "config" | "convention" | "import" | "syntax";

export interface FlavorEvidence {
  kind: FlavorEvidenceKind;
  source: string;
  detail: string;
  weight: number;
}

export interface DetectedFlavor {
  id: FlavorId;
  label: string;
  version: string | null;
  confidence: number;
  traits: string[];
  evidence: FlavorEvidence[];
}

export interface DetectedPackage {
  root: string;
  manifestPath: string | null;
  name: string | null;
  flavors: DetectedFlavor[];
}

export interface FlavorScan {
  packages: DetectedPackage[];
}

export interface FlavorContext {
  /** Optional content-hash cache supplied by the indexed graph adapter. */
  matchesContent?: (path: string, pattern: RegExp) => boolean;
  root: string;
  files: readonly { path: string; lang: string }[];
  imports: readonly { path: string; source: string }[];
}

export interface FlavorReport extends FlavorScan {}

