---
kind: concept
title: What src/workspace is for
status: proposed
anchors:
  - src/workspace/
by: claude df3fe11b 2026-10-19
created: 2026-10-19
---

Groups repositories into projects and workspaces in a registry at `~/.sgx/registry.db`, links them by the package names they publish and import, and opens several repository graphs at once so `--repo`, `--project`, `--workspace` and `--all` can run a command wide. Each repository keeps its own graph.
