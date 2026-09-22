/**
 * The A/B tasks for shop-mcp (docs/ab.md): a Next.js + Drizzle repository sgx did not write and
 * the harness's usual tasks never touch. Run with
 *
 *   bun run ab --repo ../shop-mcp --tasks scripts/ab-tasks-shop-mcp.ts --out docs/ab/<date>-shop-mcp.jsonl
 *
 * Answer keys were written from the code by hand (docs/superpowers/plans/2026-09-21-agent-harness.md
 * §2); every fact in a key names the symbol it came from.
 */
import type { AbTask } from "./ab-tasks.ts";

const READ_ONLY = "Answer from the code; do not change any file.";
/** `next typegen` first, as the repository's own script does; then every test. */
const CHECK = "bun run type-check && bun test";

export const TASKS: AbTask[] = [
  {
    id: "shop/explore-placement",
    kind: "explore",
    prompt: `In what cases can a store not be reached for a shopping action, and what does the shopper get told in each? Name the function that decides and the inputs it reads. ${READ_ONLY}`,
    key: [
      "resolvePlacement in src/lib/commerce/stores.ts decides, from a PlacementInput: store, capability (read or cart), the shopper's choice (auto, cloud, local), cloudBrowserReady and localSites",
      "the store offers no placement for the capability: 'This app can only read <store>; it cannot touch the cart there'",
      "the shopper's explicit choice leaves no candidate: for cloud, the store cannot be reached from this app's servers plus the registry's why; for local, the store does not run on your computer, set it back to Automatic in Devices",
      "a candidate is taken in registry order: cloud-api always, cloud-browser only when cloudBrowserReady, local-browser only when the store id is in localSites",
      "nothing available: one reason naming every remaining fix (no browser configured on this app's servers / no paired computer has it enabled in Devices with the runner going)",
      "under an explicit choice there is no substitution: a pinned store whose laptop is asleep is told so, not served cloud prices",
    ],
  },
  {
    id: "shop/explore-checkout-policy",
    kind: "explore",
    prompt: `When the agent wants to check out, what decides whether it runs, asks a human, or is refused, and in what order are the rules applied? ${READ_ONLY}`,
    key: [
      "decide in src/lib/shopper/policy.ts, from a PolicyInput; checkout is a spend-risk tool",
      "an unreadable total (amountCents not a finite number) asks",
      "first: sessionSpentCents + amount over sessionCapCents is a deny, telling the shopper to raise it in Preferences",
      "second: amount over the workspace budget's remainingCents is a deny; no approver is offered, raising the budget is the only way through",
      "third: an actor whose role lacks the checkout capability (can in src/lib/workspace/roles.ts) always asks, whatever the amount or mode",
      "fourth: amount over perOrderCapCents asks, even in auto mode",
      "otherwise auto mode runs and ask/assisted ask",
    ],
  },
  {
    id: "shop/explore-budget-release",
    kind: "explore",
    prompt: `Budget reserved by a checkout nobody finished has to be given back. Where does that happen, when, and why is it done where it is? ${READ_ONLY}`,
    key: [
      "releaseAbandonedCheckouts(workspaceId, now) in src/lib/shopper/orders.ts: shop_order rows in status checkout_started with a budget_id and created_at older than ABANDON_AFTER_MS, released one statement each via releaseEach with cause 'swept'",
      "called from the chat route (POST /api/chat) before the budget is read, so the policy never sees a stale remaining balance",
      "called from the /orders page",
      "releaseAbandonedCheckoutsEverywhere runs hourly from the cron declared in vercel.ts (/api/cron/release-checkouts, CRON_SECRET), for workspaces nobody visits",
      "the status is in the WHERE, so two sweeps racing release each order at most once",
      "reserveSpend in src/lib/workspace/budgets.ts returns the budget id the checkout moved, stored on shop_order.budget_id, so the release goes back to the row that was charged rather than the current month's",
    ],
  },
  {
    id: "shop/explore-approvers",
    kind: "explore",
    prompt: `Given an amount, how does the app work out who has to approve it, and which code paths consume that list? ${READ_ONLY}`,
    key: [
      "approversFor(amountCents, rules) in src/lib/workspace/approval-rules.ts",
      "rules are taken in ascending order; a rule applies when the amount is strictly above its aboveCents",
      "duplicates are collapsed by a key user:<id> or role:<role>, so the same approver is not asked twice",
      "an empty list means solo: nobody beyond the person in the chat",
      "consumed by decide in src/lib/shopper/policy.ts and by openChainForRules in src/lib/workspace/requests.ts (via rulesFor in src/lib/workspace/rules.ts), which turns the list into ApprovalStep rows with stepsFrom",
    ],
  },
  {
    id: "shop/bug-approved-limit-null",
    kind: "bug",
    prompt: "A resumed request with no approved amount is ordering whatever is in the cart. `bun test test/checkout-limit.test.ts` now fails. Find the cause and fix it. Keep the change minimal.",
    seed: { file: "src/lib/shopper/checkout.ts", from: "return money(amountCents ?? 0, currency);", to: "return money(amountCents ?? Number.MAX_SAFE_INTEGER, currency);" },
    failing: "bun test test/checkout-limit.test.ts",
    key: ["approvedLimit in src/lib/shopper/checkout.ts turns a null amount into a limit of zero (money(amountCents ?? 0, currency)), never no limit", "no other file changed"],
    check: CHECK,
  },
  {
    id: "shop/bug-exact-approved",
    kind: "bug",
    prompt: "A cart that comes to exactly the approved amount is being refused. `bun test test/checkout-limit.test.ts` fails. Find the cause and fix it. Keep the change minimal.",
    seed: { file: "src/lib/shopper/checkout.ts", from: "return total.cents <= limit.cents", to: "return total.cents < limit.cents" },
    failing: "bun test test/checkout-limit.test.ts",
    key: ["checkApprovedLimit in src/lib/shopper/checkout.ts allows total.cents <= limit.cents (equal is allowed)", "no other file changed"],
    check: CHECK,
  },
  {
    id: "shop/bug-requester-move",
    kind: "bug",
    prompt: "Requesters can no longer mark their own request as received; only buyers can. `bun test test/request-moves.test.ts` fails. Find the cause and fix it. Keep the change minimal.",
    seed: { file: "src/lib/workspace/request-moves.ts", from: "return requesterId === actor.id || can(actor.role, rule.capability);", to: "return can(actor.role, rule.capability);" },
    failing: "bun test test/request-moves.test.ts",
    key: ["mayMove in src/lib/workspace/request-moves.ts, the requester-or rule: the requester (requesterId === actor.id) or a role with the capability", "no other file changed"],
    check: CHECK,
  },
  {
    id: "shop/edit-chain-cap",
    kind: "edit",
    prompt: "Cap an approval chain at three approvers: `approversFor` must never return more than three, keeping the first three in rule order after de-duplication. Export the cap as a named constant `MAX_APPROVERS` from the same module, and add a test for it in `test/workspace.test.ts` (or the existing approval-rules test file if one exists) that would fail without the cap. Run the tests and type-check.",
    key: [
      "approversFor in src/lib/workspace/approval-rules.ts stops adding approvers at MAX_APPROVERS = 3",
      "MAX_APPROVERS is exported from src/lib/workspace/approval-rules.ts",
      "a new test builds four or more rules with distinct approvers above the amount and expects three back, in rule order",
      "existing tests and type-check still pass",
    ],
    check: CHECK,
  },
  {
    id: "shop/edit-placement-devices-link",
    kind: "edit",
    prompt: "When a shopper pinned a store to their own computer (choice `local`) and nothing local can run it, the reason should tell them where to go: end that reason with ` (/devices)`. Only that reason changes. Update the placement tests so they assert the new text, and run them with the type-check.",
    key: [
      "in resolvePlacement (src/lib/commerce/stores.ts) only the `local` branch of the no-candidate reason changes, to end with ' (/devices)'",
      "the cloud branch and the nothing-available reason are unchanged",
      "test/placement.test.ts asserts the new text",
      "type-check and tests pass",
    ],
    check: CHECK,
  },
  {
    id: "shop/refactor-approved-limit-module",
    kind: "refactor",
    prompt: "Move `approvedLimit`, `checkApprovedLimit` and `OverApprovedAmountError` out of `src/lib/shopper/checkout.ts` into a new module `src/lib/shopper/approved-limit.ts`, and update every import in the repository (source and tests) to the new module. `checkout.ts` must not re-export them. Type-check and run all tests.",
    key: [
      "src/lib/shopper/approved-limit.ts exports approvedLimit, checkApprovedLimit and OverApprovedAmountError",
      "src/lib/shopper/checkout.ts imports what it uses from ./approved-limit and no longer defines or re-exports them",
      "every importer is updated: src/agent/shopping-agent.ts, src/lib/workspace/resume.ts, test/checkout-limit.test.ts, test/resume-null-amount.test.ts",
      "type-check and tests pass",
    ],
    check: `${CHECK} && ! grep -q "export function approvedLimit" src/lib/shopper/checkout.ts`,
  },
];
