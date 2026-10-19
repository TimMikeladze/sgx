# Earlier spatial workspace validation

The user rejected the initial four-destination dashboard. That direction is superseded. The current [spatial prototype](spatial-prototype.html) restores a persistent spatial workspace and connects source, context, agent activity, alternatives and knowledge. The [revised proposal](2026-10-18-redesign-proposal.md) describes the broader product and architecture.

## What changed

The replacement has ten selectable project objects, a persistent pan/zoom canvas, an outline, multi-selection context, architecture/change/knowledge lenses, a minimap, zoom-dependent detail, source inspection, two simulated agent lanes, follow controls, main/side requests, scoped comments, branch comparison, decision acceptance, knowledge freshness and history replay.

Source paths and embedded excerpts come from the inspected checkout. Graph edges are curated concept relationships, not a complete extracted dependency graph. Agent runs, patches, discussions and decisions are simulated in browser memory. Comparison diagrams explain proposed alternatives; they are not measured implementations. There is no connected runtime or shared backend.

## Browser checks

The browser-use skill captured the rejected prototype and inspected the replacement in local Chrome using an explicit CDP target. The shared browser's background input became unreliable while another task used it. Final interaction checks therefore ran in an isolated, locally installed Chromium headless browser, using CDP mouse, keyboard and text input. The history range was changed by dispatching its input event. No browser dependency was installed.

Twenty-six journey assertions and one follow-up assertion for queued-run counting passed with zero observed JavaScript runtime exceptions. Desktop inspection used 1440×900; mobile inspection used 390×844. Screenshots were opened and visually inspected.

| Area | Verified behavior |
|---|---|
| Canvas and selection | Ten nodes render without page overflow. A node updates inspector and composer; shift-selection adds context without replacing the primary selection. Pan and zoom change the viewport. |
| Lenses, search and run focus | Changing lenses preserves selection and viewport. Search filters source results, closes and focuses the chosen object. Following an agent selects its source scope. |
| Source and communication | The current source excerpt remains distinct from the unapplied pseudocode patch. A side question records its independent mode and multi-object scope. Comments attach to the selected object. |
| Engineering decision | Comparison opens, alternative selection changes the acceptance action, and acceptance attaches a constraint while verification remains outstanding. A simulated source change flags review without erasing acceptance. |
| History and reset | Earlier history hides later acceptance, freshness changes and patches. Historical instructions and decision acceptance are disabled. Returning to live restores current state. Reset clears local mutations. |
| Mobile | Document width is 390 CSS pixels. Initial graph zoom is readable rather than fitting every object into tiny labels. Outline and inspector open, selection carries between them, and comparison fits the viewport width. |

Two issues found during inspection were fixed: the minimap overlapped the completion-knowledge node, and historical views could expose a decision accepted later. Source excerpts were also replaced with exact checkout slices rather than reformatted reconstructions. A test-harness string-escaping error was corrected before the successful browser run; it was not an application exception.

Before: [rejected dashboard](previews/rejected-dashboard.jpg).

After: [workspace](previews/spatial-workspace.jpg), [comparison](previews/branch-comparison.jpg), [knowledge review](previews/knowledge-review.jpg), [mobile canvas](previews/mobile-spatial.jpg), [mobile inspector](previews/mobile-inspector.jpg), [mobile comparison](previews/mobile-comparison.jpg).

## Existing application baseline

The original application's type-check passed before the redesign study. Its full test run returned **560 pass, 1 skip, 3 fail**; the [audit](2026-10-18-project-audit.md) records locations and diagnosis limits. Retrieval evaluation returned **50/68 expected requirements (74%)**, above the existing 70% CI threshold and below the study's 80% diagnostic threshold. These are baseline observations, not validation of the proposed architecture.

No product source or installed dependency changed during the prototype revision, so the full application suite was not repeated. The replacement's inline JavaScript was parsed/bundled with Bun, and the browser exercised the changed artifact directly. Local Markdown links were checked after the proposal rewrite.

## Scope of proof

The prototype demonstrates interaction behavior and gives the user a concrete design to evaluate. It does not establish visual acceptance or improved usability. It does not implement automatic graph layout, arbitrary symbol expansion, a live agent runtime, isolated worktrees, actual test execution, persistent knowledge storage, shared presence, authorization, multi-user synchronization or cross-repository analysis. Follow is a selection/focus demonstration using fixed simulated observations. Replay has five illustrative checkpoints, not a production event store. Clipboard integration was not independently verified.

The product proposal retains the source/flow/graph/context/usage capabilities as coordinated views, but this one-scenario prototype does not implement every analytical view. The old app's Flow navigation remains unverified after the original browser timeout. Compiled end-to-end checks, live adapter certification, concurrency/recovery tests and comparative user sessions were not run.

All study changes are under `docs/redesign/`. Existing working-tree edits were preserved. No commit, deployment, external message, runtime instruction or repository-code mutation was performed by the prototype. The original app and the design server remain separate local processes.
