/**
 * The A/B tasks for ../shop-mcp (a Next.js shopping agent), for `bun run ab --repo ../shop-mcp
 * --tasks scripts/ab-tasks-shop-mcp.ts`. Same mix as scripts/ab-tasks.ts; keys checked against
 * shop-mcp at e95c362.
 */
import type { AbTask } from "./ab-tasks.ts";

const READ_ONLY = "Answer from the code; do not change any file.";
const FIX = "This test fails. Find the root cause and fix it (the code, not the test).";
const TYPES_AND_TESTS = "bun run type-check && bun test";

export const TASKS: AbTask[] = [
  {
    id: "shop-explore-source",
    kind: "explore",
    prompt: `How does the app choose between the Shopify store and the built-in fixture catalog, and what decides whether Shopify is ready? Name the functions and environment variables. ${READ_ONLY}`,
    key: [
      "resolveSourceName (src/lib/commerce/index.ts): COMMERCE_SOURCE=fixture selects the fixture, anything else Shopify",
      "getCommerce returns fixture or shopify, and throws ShopifyNotConfiguredError when Shopify is not configured",
      "commerceStatus reports { source, ready, label } without throwing, for pages that show a connect prompt",
      "isShopifyConfigured (src/lib/commerce/shopify.ts) needs both a domain key and a token key, via firstSet",
      "domain keys include SHOPIFY_STORE_DOMAIN (also SHOPIFY_SHOP_DOMAIN, SHOPIFY_STORE_URL, NEXT_PUBLIC_SHOPIFY_STORE_DOMAIN)",
      "token keys include SHOPIFY_STOREFRONT_ACCESS_TOKEN (and three alternates, e.g. SHOPIFY_STOREFRONT_API_TOKEN)",
    ],
  },
  {
    id: "shop-explore-placement",
    kind: "explore",
    prompt: `How does resolvePlacement decide where a piece of store work runs, and what does it return when nothing can run it? ${READ_ONLY}`,
    key: [
      "resolvePlacement in src/lib/commerce/stores.ts takes store, capability (read or cart), choice (auto/cloud/local), cloudBrowserReady and localSites",
      "the offered placements are store.read or store.cart by capability; none for cart means an error saying it can only read",
      "choice filters them: auto keeps all, cloud keeps cloud-api/cloud-browser (isCloud), local keeps local-browser",
      "the first available wins: cloud-api always, cloud-browser only if cloudBrowserReady, local-browser only if localSites includes store.id",
      "an explicit choice never falls back to another placement",
      "when none is available it returns ok:false with a reason naming every fix (configure a cloud browser; enable the site on a paired computer with the runner going)",
    ],
  },
  {
    id: "shop-explore-device-tokens",
    kind: "explore",
    prompt: `How does a runner device get its token, how is the token stored, and how is it checked on each request? ${READ_ONLY}`,
    key: [
      "createPairing (src/lib/runner/devices.ts) makes a short code and a secret (makeToken: 256 random bits, base64url); only the secret's hash is stored, with an expiry",
      "hashToken is SHA-256 hex, unsalted because tokens are high-entropy",
      "claimPairing normalises the code, rejects unknown, used or expired codes, and claims it with an update guarded by claimed_at is null (single use under races)",
      "the device's tokenHash is the pairing's secretHash: the pairing secret becomes the device token, so no token is sent back",
      "the device is granted to the workspace (grantIdentity) as a separate row",
      "deviceForToken looks up by hash and excludes revoked devices (revokedAt is null) in the same query",
    ],
  },
  {
    id: "shop-explore-money",
    kind: "explore",
    prompt: `How does the app represent, parse and display prices? ${READ_ONLY}`,
    key: [
      "Money is integer cents plus a currency code (src/lib/commerce/types.ts); money(cents, currency) builds it",
      "centsFromDecimal parses the store's decimal strings by string surgery, not Number(x) * 100, to avoid float error; it throws on non-decimal input instead of returning 0",
      "formatMoney uses Intl.NumberFormat with a pinned en-US locale (to avoid hydration mismatches), falling back to '<amount> <code>' for unknown currencies",
      "discountPercent returns a whole percentage from compareAt, or null when there is no discount",
    ],
  },
  {
    id: "shop-bug-cents",
    kind: "bug",
    prompt: FIX,
    seed: { file: "src/lib/commerce/types.ts", from: "`${fraction}00`.slice(0, 2)", to: "`${fraction}00`.slice(-2)" },
    failing: "bun test test/money.test.ts",
    check: "bun test test/money.test.ts",
    key: [
      "root cause: centsFromDecimal in src/lib/commerce/types.ts takes the last two characters of the padded fraction instead of the first two",
      "fix: `${fraction}00`.slice(0, 2)",
      "no test was changed",
    ],
  },
  {
    id: "shop-bug-command-score",
    kind: "bug",
    prompt: FIX,
    seed: { file: "src/lib/command.ts", from: "if (secondary >= 0) return 100 + secondary / 100;", to: "if (secondary >= 0) return secondary / 100;" },
    failing: "bun test test/command.test.ts",
    check: "bun test test/command.test.ts",
    key: [
      "root cause: score in src/lib/command.ts ranks a hit in detail/keywords without the +100 offset, so it can outrank label hits",
      "fix: return 100 + secondary / 100",
      "no test was changed",
    ],
  },
  {
    id: "shop-bug-local-placement",
    kind: "bug",
    prompt: FIX,
    seed: { file: "src/lib/commerce/stores.ts", from: "input.localSites.includes(store.id)", to: "input.localSites.includes(store.label)" },
    failing: "bun test test/placement.test.ts",
    check: "bun test test/placement.test.ts",
    key: [
      "root cause: resolvePlacement in src/lib/commerce/stores.ts checks localSites against store.label instead of store.id",
      "fix: input.localSites.includes(store.id)",
      "no test was changed",
    ],
  },
  {
    id: "shop-edit-is-free",
    kind: "edit",
    prompt: "Add an exported `isFree(value: Money): boolean` to src/lib/commerce/types.ts, next to the other money helpers, true when the amount is zero cents. Add tests for it to test/money.test.ts.",
    check: `${TYPES_AND_TESTS} test/money.test.ts && git grep -q "export function isFree" -- src/lib/commerce/types.ts`,
    key: [
      "isFree exported from src/lib/commerce/types.ts, returning value.cents === 0",
      "tests in test/money.test.ts cover zero and a non-zero amount",
      "nothing else changed",
    ],
  },
  {
    id: "shop-edit-rename-split-handle",
    kind: "edit",
    prompt: "Rename `splitHandle` to `parseHandle` everywhere: the definition, every import and call, and the tests.",
    check: `${TYPES_AND_TESTS} && ! git grep -n splitHandle -- src test`,
    key: [
      "definition renamed in src/lib/commerce/types.ts",
      "src/agent/tools.ts import and call renamed",
      "test/preferences-parse.test.ts (import and describe) and test/requests-db.test.ts renamed",
      "no other behaviour changed",
    ],
  },
  {
    id: "shop-edit-blurb-limit",
    kind: "edit",
    prompt: "Change blurbOf's default limit from 140 to 160 characters. Update any test or doc that states the old default.",
    check: TYPES_AND_TESTS,
    key: ["blurbOf default limit = 160 in src/lib/commerce/types.ts", "no other behaviour changed", "any test asserting the 140 default updated"],
  },
  {
    id: "shop-refactor-handles",
    kind: "refactor",
    prompt: "Move `namespaceHandle` and `splitHandle` out of src/lib/commerce/types.ts into a new module src/lib/commerce/handles.ts. Update every import. No behaviour change.",
    check: `${TYPES_AND_TESTS} && test -f src/lib/commerce/handles.ts && ! git grep -nE 'export function (namespaceHandle|splitHandle)' -- src/lib/commerce/types.ts`,
    key: [
      "src/lib/commerce/handles.ts exports namespaceHandle and splitHandle with the same bodies and comments",
      "fixture.ts, shopify.ts and src/agent/tools.ts import from the new module",
      "test/preferences-parse.test.ts and test/requests-db.test.ts import from the new module (or types.ts re-exports them)",
    ],
  },
  {
    id: "shop-refactor-placement",
    kind: "refactor",
    prompt: "Split the placement decision out of src/lib/commerce/stores.ts into a new module src/lib/commerce/placement.ts: PlacementChoice, CHOICE_LABEL, choicesFor, PlacementInput, PlacementResult, resolvePlacement, placementLabel and PLACEMENT_SUMMARY. The store registry (STORES, StoreDefinition, violations, storeFor, Placement, Capability) stays. Update every import. No behaviour change.",
    check: `${TYPES_AND_TESTS} && test -f src/lib/commerce/placement.ts && ! git grep -n 'export function resolvePlacement' -- src/lib/commerce/stores.ts`,
    key: [
      "placement.ts exports the eight listed names with unchanged bodies",
      "isCloud is shared, not duplicated divergently (exported from one module or kept private in one and imported)",
      "stores.ts keeps the registry and its load-time violations assertion",
      "every importer of a moved name updated (devices actions and page, remote-source, test/placement.test.ts); files importing only registry names need no change",
    ],
  },
];
