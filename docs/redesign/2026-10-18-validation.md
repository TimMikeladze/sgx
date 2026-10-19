# Guided understanding validation

The user found the broad spatial workspace confusing and said its graphs did not make sense. They selected two priorities for the first screen: understanding what the project does/how it works, and understanding what agents are doing/what needs attention.

The current [prototype](prototype.html) shows both together. The [guided brief](2026-10-18-guided-understanding.md) records those priorities. The [earlier spatial study](spatial-prototype.html) remains a separate technical example with independent scenario state; its [validation](2026-10-18-spatial-validation.md) concerns that earlier artifact.

## What changed

The opening screen explains SGX's purpose beside a concise two-agent update and a pending decision. Its diagram answers one question with four operations. Each arrow names what passes between operations. Selecting a step reveals the input, behavior and output. Source filenames and exact excerpts are optional detail.

Three questions cover context assembly, repository indexing and changed source snapshots. Their explanations use the inspected implementation. The task view describes the desired outcome, each agent's work, the current/proposed behavior, unrun checks and a human retry decision. Saving a choice records an illustrative project constraint without claiming that code was applied or verified.

## Browser verification

The browser-use skill inspected the local page in Chrome at 1440×900. Interaction checks ran in an isolated local Chromium instance with CDP mouse, keyboard and text events. No browser dependencies were installed. Thirty assertions passed with zero observed application JavaScript runtime exceptions.

| Area | Checked behavior |
|---|---|
| First screen | Project purpose, both agents, and the pending choice are present together. Four operations are visible, arrows have specific labels, and source filenames are hidden initially. |
| Explanation | Step selection, next/previous, explicit source-name expansion, and switching among three question scopes work. Source dialogs contain exact implementation excerpts. Escape closes a dialog and restores focus. |
| Search and agent work | Search finds explanations, source and the example task. The task shows the intended outcome, agent updates, pending choice and unrun checks. Today/proposed views distinguish claiming from completion. |
| Decision | Both retry choices are selectable. Saving records the constraint, keeps implementation/tests outstanding, and updates the entry-screen work summary. Reset restores the pending decision. The earlier spatial study remains reachable for that change. |
| Mobile | At 390×844, both first-screen priorities are visible without horizontal page overflow. Selecting a stage brings its explanation into view. Source/decision dialogs fit the width; navigation opens and closes when selecting a task. |

Screenshots were opened and visually inspected at desktop and mobile sizes. Inspection found and corrected a mobile selector that hid the search icon along with its label. Rendering a selected step now preserves keyboard focus. A scroll assertion was corrected to account for the browser reaching the end of the document; the heading remains readable below the fixed header.

Before: [broad spatial workspace](previews/before-guidance.jpg).

After: [project and agent summary](previews/guided-project.jpg), [agent task](previews/guided-agent-work.jpg), [source evidence](previews/guided-source.jpg), [retry decision](previews/guided-decision.jpg), [mobile entry](previews/guided-mobile.jpg), [mobile task](previews/guided-mobile-work.jpg), [mobile source](previews/guided-mobile-source.jpg).

The inline JavaScript was parsed/bundled with Bun. Relative Markdown links were checked. Source excerpts were checked against their recorded checkout line ranges.

## Boundaries

These checks establish prototype behavior. They do not establish that the user now understands the product, accepts the visual direction, or performs engineering work more effectively. No comparative comprehension session has been run.

The project explanations and source excerpts are grounded in the inspected checkout. Diagrams summarize behavior and are not execution traces. Agent updates, the proposed change, retry choices and saved decisions are simulated in browser memory. No live agent receives an instruction, no source file is changed by the controls, and no shared knowledge service exists behind them.

The guided prototype supports three authored questions. Search only searches that example content and its source excerpts. It does not answer arbitrary questions, generate diagrams, evaluate retries, execute tests or persist shared decisions. The retained spatial study has its own independent scenario; moving between the studies does not transfer a choice.

All changes are under `docs/redesign/`. Existing product edits and running app were preserved. No commit, deployment, dependency installation or external message was made. The original app's earlier baseline remains: type-check passed; 560 tests passed, 1 skipped, 3 failed. Failure locations and limits are recorded in the [audit](2026-10-18-project-audit.md). The application suite was not repeated for this HTML/documentation revision.
