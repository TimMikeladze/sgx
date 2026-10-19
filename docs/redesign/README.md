# SGX project-understanding study

Open the [guided prototype](prototype.html). The first screen explains what SGX does and shows the agents' work and pending decision together. Select a diagram step to read its input, behavior and output; open source evidence only when needed.

The user found the broad spatial revision confusing. The current entry experience answers one project question at a time and gives each arrow a specific meaning. The [earlier spatial study](spatial-prototype.html) remains a separate example for deeper technical inspection; its scenario state is independent.

| Artifact | Contents |
|---|---|
| [Project audit](2026-10-18-project-audit.md) | Existing capabilities, architectural gaps, source evidence, baseline tests and retrieval results |
| [Revised proposal](2026-10-18-redesign-proposal.md) | Spatial interaction model, retained analytical depth, multi-agent work, branch comparison, knowledge, collaboration and integration contracts |
| [Current revision brief](2026-10-18-guided-understanding.md) | User priorities, question-driven explanations and progressive access to detail |
| [Integration research](2026-10-18-agent-integration-research.md) | Official protocol/runtime sources and installed Codex schema inspection |
| [Validation](2026-10-18-validation.md) | Browser checks, source boundaries, screenshots and unimplemented production requirements |

Before: [broad spatial workspace](previews/before-guidance.jpg). After: [project understanding and agent summary](previews/guided-project.jpg), [agent work](previews/guided-agent-work.jpg), [source evidence](previews/guided-source.jpg), [retry decision](previews/guided-decision.jpg), [mobile entry](previews/guided-mobile.jpg).

The prototype is self-contained. To serve it from the repository root:

```sh
python3 -m http.server 0 --bind 127.0.0.1 --directory docs/redesign
```

Open the printed local URL followed by `/prototype.html`. Port `0` selects an available port. Browser-local scenario state resets on reload or **Reset example**.

The source excerpts and paths come from this checkout. The diagrams are authored behavioral explanations, not live execution traces. Agent activity, branches, changes, discussions and decisions are explicitly simulated. No runtime or shared collaboration service is connected.

## Scope

The requested study covers project understanding, visibility into agent work, durable project/concept knowledge, team collaboration, engineering decisions and agent integration, with full creative freedom and no compatibility requirement.

The primary audience is assumed to be developers and small engineering teams working with several coding agents across repositories. The existing app remains separate. This study changes only files under `docs/redesign/`; it does not implement a replacement application.

The audit used commit `d47c9e3` plus the pre-existing working-tree edits. Historical A/B results are not current benchmark results. Browser checks establish prototype behavior, not user acceptance or improved engineering outcomes.
