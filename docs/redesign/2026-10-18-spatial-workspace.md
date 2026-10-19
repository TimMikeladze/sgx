# SGX spatial workspace revision

The first proposal removed too much of SGX's interaction model. The user rejected it. Replace its four-page dashboard with a persistent spatial workspace. Preserve the source audit and protocol research; revise the product recommendation.

## What to build

One project surface connects architecture, code, knowledge, agent activity and engineering decisions. The canvas keeps its position as the user changes lenses. A project outline provides a keyboard-accessible equivalent. Selection binds the inspector, source view, activity and conversation to the same scope.

The prototype demonstrates a proposed change to SGX's agent request lifecycle. Its source areas come from this repository; agent work, checks, conversations, decisions and team presence are explicitly a simulation. No command is sent to an agent and no source file is modified by prototype controls.

```
project / branch                search                     scenario
saved spaces          objective / plan / review controls
                      architecture | changes | knowledge
project outline       persistent graph             contextual inspector
                      concepts + code + work       evidence / source / discussion
agent runs            scoped composer              proposed decision
                      activity lanes / replay
```

## Interaction contract

1. Navigate the graph with pan, zoom, fit, a minimap and semantic detail levels. Select or shift-select nodes; preserve scope when changing lenses. Search focuses a result and opens its inspector.
2. Follow either simulated agent. Inspect its current scope, activity, changed files and read-only side investigation. A main instruction and a side question have different delivery records.
3. Inspect a decision on the graph. Compare two alternatives, their affected nodes, source changes and verification gaps. Accepting a simulated option adds an accepted constraint to project knowledge; it never claims to apply code.
4. Scrub activity history. Graph state, available changes and agent progress reflect that point. Return to the live scenario before sending instructions or accepting decisions.
5. Inspect source-backed knowledge and discussion in place. A simulated source change marks its supporting knowledge for review; it does not erase human acceptance.

## Visual plan

Color tokens: canvas `#10141a`, panels `#181d25`, raised surfaces `#202733`, text `#e4e9f2`, code/agent blue `#91baff`, knowledge mint `#86d7bb`. Amber `#efc078` marks pending decisions; it is a semantic exception. Uniform outlines and full-surface tint indicate selection, without accent rails.

Typography: the system sans stack for navigation and explanations; the system monospace stack for file paths, source, revisions and time. This is an engineering workbench: dense controls, readable explanatory text and larger concept labels. No display headline, KPI row or stock card grid.

The memorable element is the connected project surface. Grouped code neighborhoods sit below conceptual relationships. Agent labels occupy the areas they are investigating. An amber decision joins the branches it affects. Panels remain quiet enough to read code and evidence. Selection gets stronger contrast than background context; edge labels explain relationships rather than suggesting all connections mean the same thing.

Review against the brief: a dark recolor of the rejected dashboard would preserve its failure. The layout therefore restores the canvas, uses coordinated scope across panels, and adds functional branch comparison and history. Advanced capabilities remain available through keyboard shortcuts and contextual actions rather than being discarded to achieve fewer pages.

## Verification

Capture the rejected dashboard before replacing it. Inspect the replacement at 1440×900 and 390×844. Exercise selection, multi-selection, lenses, zoom/pan, search, source inspection, branch comparison, decision acceptance, side investigation, replay, and knowledge invalidation. Save screenshots and report precisely which behavior is simulated. Update the proposal, index and validation report so the rejected direction is not presented as the recommendation.
