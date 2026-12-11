# Shoal DB — guide for Claude

Read this first; it replaces re-exploring the repository.

## What this is
Rust hybrid search database: BM25 + vectors (exact kNN and IVF) + RRF fusion + attribute filters,
persisted on object storage (S3/MinIO or `file://`) with a memory + disk cache. HTTP API on :8080,
optional Node embed proxy on :8090 (Gemini embeddings, falls back to BM25 without a key).

## Layout
- Workspace members (the code that is built and tested): `crates/shoal-core`, `crates/shoal-cache`,
  `crates/shoal-query`, `crates/shoal-server`.
- `crates/gannet-*`, `crates/reef-*`, `crates/shoal-it` are earlier-milestone crates, **not** workspace
  members. Do not assume they compile or are used.
- `cli/`, `sdks/` (Python, TypeScript), `deploy/` (Docker, Helm, k8s, `embed-proxy.js`), `e2e/`,
  `benchmarks/`, `demos/`, `examples/`, `docs/` (start with `docs/architecture.md`).
- History: the project used to be six `milestone-*` folders; see `docs/milestones/README.md`.

## Key facts (verified)
- The server's BM25 uses `tokenize()` in `crates/shoal-server/src/engine/query.rs`, which calls
  `shoal_core::analysis::analyze` (lowercase, accent folding, light Spanish stemming, Spanish
  stopwords; `SHOAL_TEXT_STEMMER=none` disables stemming and stopwords). It scans the corpus per query.
  `crates/shoal-query`'s own tokenizer is not on that path.
- API: `POST /v1/orgs/{org}/projects/{project}/namespaces` `{"name":...}`;
  `.../namespaces/{ns}/documents` `{"documents":[{id, text:{field:..}, vector?, attributes:{}}]}`
  (max 10,000 per request); `.../{ns}/query` `{text:{query}, vector?, filter?, top_k}` (top_k is capped at 1,000);
  `.../{ns}/documents/delete` `{ids:[..]}` or `{filter:..}`.
- Filters are externally tagged JSON: `{"and":[{"eq":{"field":"f","value":v}},{"gt":...}]}`; also
  `not_eq, gte, lt, lte, in, contains_any, glob, or, not`.
- Dev auth: `Authorization: Bearer dev-root-key` — change `SHOAL_ROOT_API_KEY` before exposing a server.
- `minio/minio` is no longer published: use `deploy/docker/docker-compose.local.yml` (file:// storage).

## Build and test
Docker is enough (no local Rust needed):
```
docker run --rm -v "$PWD:/src" -w /src rust:1-bookworm cargo test --workspace --lib --bins
docker compose -f deploy/docker/docker-compose.local.yml up -d --build
```
Known issue: `crates/shoal-query/tests/planner_executor.rs` targets an older query API and does not
compile, so `cargo test --workspace` fails on it; everything else passes.

## How we work
- `main` is the shared core. Work on a branch and open a pull request; do not push to `main` directly.
- Keep use-case code out of the core: applications built on Shoal (a retail product search, an MCP
  context engine, …) live in their own repositories or folders and talk to Shoal over its HTTP API.
  Generic improvements they need (analyzers, filters, APIs) come back to the core as pull requests.
- Never commit data, `.env` files, API keys, indexed content or business information.
