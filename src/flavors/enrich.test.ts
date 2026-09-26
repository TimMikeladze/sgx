import { expect, test } from "bun:test";
import { enrichParseResult } from "./enrich.ts";
import { normalizeRoute } from "./routes.ts";
import type { ParseResult, SymbolRecord } from "../parse/types.ts";

function fixture(path: string, source: string): ParseResult {
  const module: SymbolRecord = {
    name: path.slice(path.lastIndexOf("/") + 1).replace(/\.[^.]+$/, ""), qualname: "", kind: "module", parent: null,
    startLine: 1, endLine: source.split("\n").length, startByte: 0, endByte: Buffer.byteLength(source),
    signature: "", doc: "", exported: false, complexity: 1, sigHash: "", bodyHash: Bun.hash(source).toString(36),
  };
  return { path, lang: path.endsWith(".py") ? "python" : "tsx", status: "ok", size: Buffer.byteLength(source), loc: source.split("\n").length, hash: Bun.hash(source).toString(36), symbols: [module], refs: [], imports: [], exports: [], tests: [], locals: [], entry: false };
}

const generated = (path: string, source = "export default function Page() {}") => enrichParseResult(fixture(path, source), source).symbols.slice(1).map((s) => [s.kind, s.name, s.signature]);

test("Next app conventions produce normalized page and route symbols", () => {
  expect(generated("app/(shop)/products/[id]/page.tsx")).toEqual([["page", "/products/:id", "page /products/:id"]]);
  expect(generated("app/api/users/[...slug]/route.ts", "export async function GET() {}\nexport const POST = () => null")).toEqual([
    ["route", "GET /api/users/*slug", "GET /api/users/*slug"],
    ["route", "POST /api/users/*slug", "POST /api/users/*slug"],
  ]);
  expect(generated("src/app/@modal/(.)photo/[id]/page.tsx")).toEqual([["page", "/photo/:id", "page /photo/:id"]]);
  expect(generated("src/app/docs/[[...slug]]/layout.tsx")).toEqual([["layout", "/docs/*slug?", "layout /docs/*slug?"]]);
  expect(generated("apps/web/app/page.tsx")).toEqual([["page", "/", "page /"]]);
  expect(generated("apps/web/src/app/feed/@modal/(..)photo/[id]/page.tsx")).toEqual([["page", "/photo/:id", "page /photo/:id"]]);
});

test("Next pages and middleware conventions exclude lookalikes", () => {
  expect(generated("pages/blog/[slug].tsx")).toEqual([["page", "/blog/:slug", "page /blog/:slug"]]);
  expect(generated("pages/index.tsx")).toEqual([["page", "/", "page /"]]);
  expect(generated("middleware.ts", "export function middleware() {}" )).toEqual([["middleware", "/", "middleware /"]]);
  expect(generated("src/proxy.ts", "export function proxy() {}" )).toEqual([["proxy", "/", "proxy /"]]);
  expect(generated("apps/web/proxy.ts", "export function proxy() {}" )).toEqual([["proxy", "/", "proxy /"]]);
  expect(generated("pages/_middleware.ts", "export default function middleware() {}" )).toEqual([["middleware", "/", "middleware /"]]);
  expect(generated("components/page.tsx")).toEqual([]);
  expect(generated("src/app/page-helper.tsx")).toEqual([]);
});

test("FastAPI decorators include literal router prefixes and normalized parameters", () => {
  const source = `from fastapi import FastAPI, APIRouter
app = FastAPI()
router = APIRouter(prefix="/v1")
app.include_router(router, prefix="/api")

@router.get("/users/{id}")
def user(id: int): return id

@app.post("/orders/{rest:path}")
async def order(rest: str): return rest
`;
  expect(generated("api.py", source)).toEqual([
    ["route", "GET /api/v1/users/:id", "GET /api/v1/users/:id"],
    ["route", "POST /orders/*rest", "POST /orders/*rest"],
  ]);
  // Each route spans its decorator and handler, not the whole file.
  const routes = enrichParseResult(fixture("api.py", source), source).symbols.filter((s) => s.kind === "route");
  expect(routes.map((s) => s.startLine)).toEqual([6, 9]);
  expect(normalizeRoute("get", "/users/42/?tab=info")).toEqual({ method: "GET", path: "/users/42", key: "GET /users/42" });
});

test("malformed FastAPI decorators do not invent endpoints", () => {
  expect(generated("api.py", "app = FastAPI()\n@app.get('/broken'\ndef nope(): pass")).toEqual([]);
});

test("FastAPI handles stacked decorators, nested options, and router mount chains", () => {
  const source = `from fastapi import FastAPI, APIRouter, Depends
app = FastAPI()
v1 = APIRouter()
users = APIRouter()
v1.include_router(users, prefix="/v1")
app.include_router(v1, prefix="/api")

@users.get("/users", dependencies=[Depends(auth)])
@users.post("/users")
def all_users(): return []
`;
  expect(generated("apps/api/app.py", source)).toEqual([
    ["route", "GET /api/v1/users", "GET /api/v1/users"],
    ["route", "POST /api/v1/users", "POST /api/v1/users"],
  ]);
});
