# How Shoal was built: milestones

Shoal was first delivered as six milestone folders (`milestone-82` … `milestone-87`) plus a unified
`shoal-build/` workspace. They have been merged into the single workspace at the repository root.
The original folders are preserved in the git history (commits before the reorganization).

| Milestone | Layer | Where it lives now |
|---|---|---|
| 82 — **Gannet** | Immutable segment format, object-store abstraction (`file://`, `s3://`), checksums, reader/writer primitives | `crates/shoal-core` (`segment.rs`, `storage.rs`, `layout.rs`) |
| 83 — **Reef** | Write-ahead log, background indexer, segment compaction, O(1) namespace branching | `crates/shoal-core` (`wal.rs`), `crates/shoal-server/src/engine` |
| 84 — **Query** | BM25 inverted index, vector similarity, attribute filter planner, Reciprocal Rank Fusion | `crates/shoal-query` |
| 85 — **Server** | Multi-tenant HTTP API, two-tier cache, RBAC auth, quotas, rate limiting, audit logs | `crates/shoal-server`, `crates/shoal-cache` |
| 86 — **Ecosystem & deploy** | Python/TypeScript SDKs, CLI, Docker Compose, Helm, Kubernetes, e2e tests | `sdks/`, `cli/`, `deploy/`, `e2e/` |
| 87 — **Reference apps & benchmarks** | Semantic search, RAG with citations, multi-tenant SaaS, observability | `demos/`, `benchmarks/` |

Where a milestone had its own version of a document that was later rewritten, the older version is kept
next to this file (for example `milestone-82-architecture.md`, the long-form storage design).
