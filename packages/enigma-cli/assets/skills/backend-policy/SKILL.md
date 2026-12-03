---
name: backend-policy
description: Backend/API architecture - controller-service-repository layering, modern TypeScript project configuration (target/module/moduleResolution, strict flags, and the `@/*` path alias), request/response handling, API and request optimization (batching, avoiding redundant calls), server-side caching (Redis) with invalidation, bounded state (store only what is needed, remove what is no longer used, give everything stored a designed end), and Zod boundary validation. Use when designing or changing API endpoints, services, controllers, server business logic, or backend request flow, and when scaffolding or fixing a backend's tsconfig.
---

# Backend & API Architecture Policy

## Activation Scope

- Apply whenever the task involves API endpoints, server business logic, services, controllers, or backend request flow.
- Owns server-side layering, the TypeScript project configuration a backend is built on, API/request optimization, and server-side caching. Strict input validation rules live in validation-policy; persistence and query rules live in database-expert; import style lives in ciphera-style-policy.

---

## TypeScript Project Configuration

The tsconfig is set once, at scaffold time, and every import in the project inherits the consequences. Get it wrong and the cost shows up as noise in thousands of specifiers.

- Pick the emit story first, because it decides everything else:
  - **Bundled or run from source** - tsup/esbuild/Vite/Next, or executed by tsx or Bun. This is the default for a service or a CLI. Use `"module": "esnext"` with `"moduleResolution": "bundler"`, and specifiers carry no file extension.
  - **Emitted by `tsc` for Node's own ESM loader** - a published library that ships plain `.js` and has no build step beyond `tsc`. Use `"module": "nodenext"`, and then every relative specifier MUST end in `.js` (Node's loader does no extension guessing). That is the price of the choice; do not pay it by accident on a service that is bundled anyway.
- Never `"moduleResolution": "node"` (or `"node10"`). It is the pre-2022 resolver and it ignores a package's `exports` map, so a modern dependency resolves to the wrong entry point or fails outright. Never a `"target"` below `es2022` either - it downlevels syntax every runtime you support has shipped for years.
- Baseline for a new backend:

```jsonc
{
  "compilerOptions": {
    "target": "es2022",
    "lib": ["es2023"],
    "module": "esnext",
    "moduleResolution": "bundler",
    "strict": true,
    "noUncheckedIndexedAccess": true,   // arr[i] is T | undefined, which is the truth
    "verbatimModuleSyntax": true,       // type imports erase predictably, no surprise runtime import
    "esModuleInterop": true,
    "skipLibCheck": true,
    "forceConsistentCasingInFileNames": true,
    "noEmit": true,                     // the bundler emits; tsc only typechecks
    "baseUrl": ".",
    "paths": { "@/*": ["./src/*"] }
  },
  "include": ["src"]
}
```

- The `paths` alias is part of the baseline, not an optional extra: services, repositories and schemas are imported across the whole tree, and `../../../lib/db` is the shape that makes moving a module a repo-wide edit. Import through `@/` and specifier stability comes for free (ciphera-style-policy owns the import-style rules).
- Declare the alias in every consumer that resolves modules itself, or it only works in the editor: the bundler config where it does not read tsconfig, `moduleNameMapper` for Jest, `vite-tsconfig-paths` for Vitest. Bun and tsx read tsconfig directly and need nothing.
- Typechecking is a gate, not an editor feature: `tsc --noEmit` runs in the same command as the tests.

---

## Layered Structure (Separation of Concerns)

- Separate controllers, services, repositories, and validators into distinct layers.
- Controller/route handler: parse and validate input, call a service, shape the response. No business logic.
- Service: business logic and orchestration. Reusable and domain-focused. No HTTP or framework details.
- Repository/data access: the only layer that talks to the database (per database-expert). No business logic. On a TypeScript/JavaScript/Node/Bun stack that layer is the Prisma client over PostgreSQL by default - pick it without asking, and use another ORM only when the user, the requirements, or the existing codebase names one.
- Validator/schema: input contracts via Zod or equivalent (per validation-policy).
- Do not place business logic in route handlers, and do not place data access in services - go through the repository.

---

## Boundary Validation

- Validate every incoming request at the controller boundary before any business logic runs, using Zod (or equivalent) schemas.
- Share schemas with the frontend where possible; schemas are the single source of truth.
- Full validation and error-handling rules are owned by validation-policy - apply it; do not duplicate them here.
- Never expose internal errors, stack traces, or schemas to clients.

---

## API & Request Optimization

- Minimize external requests; prefer batching or aggregation over many small calls.
- Avoid redundant network calls and duplicate work within a request.
- Skip no-op writes: if a mutation would set fields to the values they already hold, short-circuit before touching the database - no write, no domain event, no cache invalidation - and return the unchanged resource. Compare the incoming values against the current row (or a version/ETag). The client applies the same rule (frontend-policy); the server is the authority.
- Merge requests when possible; coalesce concurrent identical work.
- Avoid N+1 queries; batch data access (delegate query specifics to database-expert).
- Return only the fields the client needs; avoid overfetching.
- Paginate large collections (prefer keyset/seek pagination per database-expert); expose a cursor-based endpoint so the client can do virtualized infinite scroll or pagination (frontend-policy).
- **Every collection a user can grow without limit is served as if it held billions** - the same latency for the first page of an empty account and of the largest one. That means, from the first version and unasked:
  - A list endpoint takes `cursor` (opaque, encodes the sort key plus a unique tiebreaker), `limit` (defaulted and capped server-side, so a client cannot ask for a million), the filters and the sort, and answers `{ items, nextCursor }` (plus `prevCursor` when the client scrolls both ways). No total by default; an estimate or a maintained counter when the product shows one (database-expert).
  - Search runs server-side over an index (full-text or trigram), with the same cursor contract - it is what a picker's built-in search field calls (frontend-policy). A "list all projects for the dropdown" endpoint is the defect, not a shortcut.
  - Filter options are a facets endpoint (value plus count over the filtered set), never derived by the client from a loaded page.
  - Bulk mutations ("delete the 12,408 matching", "archive all selected") take the FILTER plus excluded ids, not an id array, and run as an idempotent background job: return a job id at once, process in batches (database-expert), report progress, accept a cancel, and record a result summary. Never one request per row from the browser, never a single unbounded `UPDATE ... WHERE` inside the request.
  - Export streams (a cursor-paged read written straight to the response or to object storage) or builds as a background job that notifies with a short-lived download link; it never loads the set into memory and never relies on a request staying open past the platform timeout.
  - Every one of these is rate limited per account and authorized per row the same way the single-record endpoint is.
- Do not block a whole response on one slow aggregate. Split independent data into separate endpoints, or fetch the parts in parallel server-side and return/stream each as it is ready, so the client can render progressively instead of waiting on the slowest query.

---

## Server-Side Caching (Redis)

Cache expensive or hot reads on the server to reduce database load, complementing the client cache (frontend-policy). The layered model: client cache absorbs most reads, Redis absorbs the rest, the database is queried least.

### When to cache

- Cache read-heavy, expensive-to-compute, or frequently requested data.
- Reach for the client cache first (frontend-policy): it removes the request instead of serving it faster, so it costs this service nothing. A server cache is for what the client cannot hold - an expensive computation shared across users, a payload too large or too sensitive to sit on a device, or a rate-limited upstream you are shielding.
- Support the client's revalidation instead of making it re-download: answer with an `ETag`/`Last-Modified` and honour `If-None-Match`/`If-Modified-Since` with a `304`, so an unchanged resource costs a header exchange and no body.
- Do not cache data that must always be strongly consistent unless invalidation is immediate and reliable.
- Never cache secrets or sensitive data without encryption and strict access control.

### Patterns

- Use cache-aside (lazy loading): on miss, load from DB, then populate the cache with an explicit TTL.
- Always set a TTL; never cache indefinitely without an expiry or invalidation trigger.
- Add small TTL jitter to avoid synchronized expiry and thundering-herd reloads.
- Use a lock or single-flight on cache miss for hot keys to prevent stampedes.

### Invalidation (mandatory)

- Invalidate or update the cached value immediately after any mutation that changes it.
- Keep a single source of truth: the database is authoritative; the cache is derived (see database-expert).
- Use clear, namespaced, versioned cache keys so related entries can be invalidated together.

---

## Resilience & Rate Limiting

- Apply rate limiting and return proper 429 responses with Retry-After headers.
- Make external/service calls resilient: timeouts, bounded retries with backoff, and circuit breaking where appropriate.
- Keep requests idempotent where possible; use idempotency keys for unsafe operations that may be retried.
- Fail gracefully and degrade (e.g. serve cached data) instead of cascading failures.

---

## Bounded State

Storage is a cost that compounds: every row, column, key, file, process and open connection that is not strictly needed slows the queries, indexes, backups and scans that touch it, and grows without limit at scale. Keeping what nothing needs is a scalability defect, not a safe default.

- Store only what something reads and needs: never a value derivable from what is already stored, a copy of data another store owns, a field or table no code path reads, or a log, history or snapshot nobody consumes. When unsure whether it is needed, it is not stored until a reader exists. Audit trails, legal or compliance retention and backups are needed even without a code reader: keep them under their retention policy, never skip or delete them as unused.
- What stops being used goes in the same change that stops using it: a column, table, index, flag, cache key, queue, file, bucket, job, env var or config key whose last reader or writer you removed. Remove it safely, never losing data a user still owns, with expand-and-contract (database-expert): this change stops every read and write; the drop ships in a later deploy, once no running version touches it, with a backup or export taken first, since a down migration cannot bring dropped data back. Until then the pending drop is tracked so it is not forgotten.
- Whatever you create - persisted, cached or held open - is designed with its end in the same change: what ends it, when, and what goes with it. If nothing ever ends it, it is a leak.
- End it on the event that makes it useless (the owner revokes, disconnects, finishes or is deleted), and on time for whatever simply expires: a native TTL where the store has one, otherwise an idempotent, batched purge on an indexed expiry column. Never rely on an unrelated later write to clean up.
- Removing a thing removes or detaches what depends on it and releases what it holds open; nothing is left orphaned or running.
- Where a user can reasonably come back, keep it for a stated grace window, then remove it. What must be kept (audit, legal) is kept under a named retention policy (personal data: database-expert), never "forever".
- The fix is retroactive: what already accumulated is cleaned up too. A test proves expired or orphaned state goes and live state stays.
---

## Observability

- Log enough context to trace a request end to end, without logging secrets or sensitive values.
- Surface metrics for latency, error rate, cache hit ratio, and rate-limit rejections.
- Distinguish client errors (4xx) from server errors (5xx) consistently.