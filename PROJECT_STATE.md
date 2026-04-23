# Project State

## Repo
- Hono framework (cloned from honojs/hono, depth 1) into project root.
- Source in `src/`. Key files:
  - `src/hono-base.ts` (539 LOC) — registers middleware via `app.use`, dispatches via `compose`.
  - `src/compose.ts` (73 LOC) — linear `c.next()` middleware chain.
  - `src/context.ts` (780 LOC) — `Context` class with `c.set/c.get` typed via generics.
  - `src/types.ts` — `MiddlewareHandler`, `Env`, variable inference types.
  - `src/middleware/` — built-in middlewares (cors, etc.).
- Tests with vitest. Project test script: `tsc --noEmit && vitest --run`.

## Task (high level)
1. Refactor middleware system to a plugin architecture with `dependsOn: [...]`, topological sort, cycle detection.
2. Add built-in OpenTelemetry middleware `otel({ serviceName })` with zero overhead when not enabled — span around route match, each middleware, and request/response lifecycle.
3. Make Context types auto-infer variables injected by declared dependencies (no manual generics).
4. Keep all existing 4300+ tests green; add new tests for plugin system + OTel.

## Baseline (recorded before any refactor)

### Environment
- `bun` v? (path `/home/tomiya/.bun/bin/bun`), `pnpm`, `node` v22.22.0 available.
- `bun install` succeeded, 764 packages installed (~118s).

### `tsc --noEmit -p tsconfig.spec.json`
- **PASS** (exit 0). Wall: **16.59s**. Max RSS ~840 MB.
- (Plain `tsc --noEmit` is a no-op because root `tsconfig.json` has `files: []` with project references; the meaningful type-check is `tsconfig.spec.json` which `package.json`'s `test` script uses indirectly via the default `tsc --noEmit` resolution against `tsconfig.json` references.)
- For regression checks during refactor, use: `npx tsc --noEmit -p tsconfig.spec.json` (and optionally `-p tsconfig.build.json`).

### `npx vitest --run` (full suite)
- **Test files:** 144 (142 passed, 2 failed)
- **Tests:** 4352 total — **4314 passed, 5 failed, 33 skipped**
- **Wall clock duration:** ~67–80 s (varies; vitest reports `Duration 67–77s`, `/usr/bin/time` wall ~72–86s)
- **Two runs produced slightly different failure sets** — failures are split between *environmental/flaky* and *deterministic environment-unsupported* categories.

#### Pre-existing failures (NOT caused by this task — must be ignored as baseline noise)

Deterministic / environment (sandbox lacks outbound network to wrangler dev server on 127.0.0.1:7900):
1. `|workerd| index.test.ts > workerd > Should return 200 response with the runtime key` — `fetch failed` / `SocketError: other side closed` (wrangler dev unreachable)
2. `|workerd| index.test.ts > workerd > Should return 200 response with the environment variable` — same cause
3. `|workerd| index.test.ts > workerd > Should return 200 response with the true message` — same cause
4. `|workerd| index.test.ts > workerd with NO_COLOR > Should return 200 response with the false message` — same cause

Flaky timeouts (sandbox is slow; default 5 s timeout exceeded — observed in one or both runs):
5a. `|main| src/middleware/compress/index.test.ts > Compress Middleware > Streaming Responses > should compress streaming responses written in multiple chunks` — `Test timed out in 5000ms` (run 1)
5b. `|node| index.test.ts > stream > Should call onAbort` — `Test timed out in 5000ms` (run 2)

#### Baseline pass count to preserve
- After our refactor, **all 4314 currently-passing tests must still pass.** The 5 listed failures above are pre-existing and may be ignored when regression-checking; new failures in any other test indicate a real regression.
- Re-run regression check: `npx vitest --run` — expect ≤5 failures, all from the list above. To isolate framework tests only (excluding workerd/runtime tests that need external infra), use `npx vitest --run --project main` (≈the `main` project shown in output).

### Logs preserved
- `/tmp/vitest_full.log` — full verbose vitest output of run 2.
- `/tmp/vitest.out` — tail of run 1.
- `/tmp/tsc2.time` — `time -v` output for tsc spec build.
- `/tmp/vt.time` — `time -v` output for vitest run 1.

## Status
- ✅ Dependencies installed (`bun install`).
- ✅ Baseline test results recorded (4314 pass / 5 pre-existing failures / 33 skipped).
- ✅ Baseline `tsc --noEmit -p tsconfig.spec.json` recorded (PASS, ~16.6 s).
- ⏭️ Source code unmodified. Ready for refactor sub-agents.

## Constraints / Notes
- Backward compatibility with `app.use(handler)` (no `dependsOn`) is mandatory — those tests use the linear chain semantics.
- `compose.ts` semantics (await next(), post-handlers run in reverse) MUST be preserved for plugins without deps; for plugins with deps, define semantics carefully (deps run-and-complete-before, OR deps' "before" phase runs before — pick the simpler one and document).
- Zero-overhead OTel: gate all instrumentation behind a flag set by the otel middleware on first request; if not registered, no try/catch, no extra allocation in hot path.
- Use peerDependency for `@opentelemetry/api` so it's optional.
- For regression checks during dev, prefer the faster `npx vitest --run --project main` (skips runtime-tests projects that depend on wrangler/network).

---

## Subtask 2 (plugin/dependency middleware system) — COMPLETED

### Files added
- `src/plugin.ts` (≈230 LOC) — `definePlugin`, `isPlugin`, `findDependencyCycle` (iterative DFS), `topoSortPlugins` (stable Kahn's, throws `PluginDependencyError` on missing dep).
- `src/plugin.test.ts` (≈290 LOC, 19 tests) — definePlugin metadata, topoSort ordering/diamond/missing-dep, cycle detection (2- and 3-node), Hono integration: ordering, backward-compat, plain-middleware barrier, cycle at registration, missing-dep at request time, mixed plain+plugin chains.

### Files modified
- `src/compose.ts` — added `sortMiddlewareWithPlugins` helper. Fast path: scans for any plugin handler; if none, returns the original list reference (zero overhead for legacy chains). Plugin runs (consecutive plugin handlers between plain-middleware barriers) are topologically sorted via `topoSortPlugins` at *first invocation* (lazy, then memoised) so any thrown `PluginDependencyError` flows through the framework's request-time onError handler.
- `src/hono-base.ts` — imports `findDependencyCycle`, `getPluginName`, `getPluginDependsOn`, `isPlugin`. Added private field `#pluginGraph: Map<string, readonly string[]>` and helper `#registerPluginIfAny(handler)` invoked from `app.use(...)`. On every plugin registration the cumulative graph is re-checked for cycles via iterative DFS; on detection the new plugin is rolled back from the graph and a `PluginDependencyError` is thrown synchronously with message `"Plugin dependency cycle detected: a -> b -> a. Remove one of the \`dependsOn\` declarations to break the cycle."`.
- `src/index.ts` — re-exports `definePlugin`, type `DefinePluginOptions`, type `PluginHandler`.
- `src/compose.test.ts` — added 3 tests covering: plugin reorder via dependency, fast-path no-op for non-plugin chains, plain-middleware barrier behaviour.

### Semantics chosen
- **Backward compat (a):** Plain `app.use(handler)` chains never enter `topoSortPlugins`; the fast-path scan in `sortMiddlewareWithPlugins` returns the same array reference, so `compose` behaves exactly as before. All 4314 baseline-passing tests still pass.
- **Plugin form (b):** Handlers tagged via `definePlugin({ name, dependsOn?, handler })` carry `__honoPluginName` + `__honoPluginDependsOn` own properties (NOT `Function.name` to avoid runtime conflicts). `app.use` adds the plugin to a per-app graph and runs cycle detection at *registration time*; cycles throw with the offending cycle path listed. Topo sort happens per-request in `compose`, only over consecutive plugin handlers (plain handlers act as barriers — a plugin will never be moved across a plain middleware).
- **`await next()` semantics (c):** Preserved — `compose` uses the same dispatch loop as before; only the *order* of plugin entries in the middleware array is changed by `sortMiddlewareWithPlugins`. Stable Kahn's keeps registration order as a tiebreaker.
- **Missing dependency:** Reported at request-dispatch time via `PluginDependencyError` with message `'Plugin "X" declares dependency on "Y", but no plugin with that name is registered in the matched middleware chain. ...'`. The error is routed through the normal onError handler (defaults to 500).
- **`definePlugin` helper (d):** Exported from `src/index.ts`.

### Test results
- `npx tsc --noEmit -p tsconfig.spec.json` → PASS (~20s).
- `npx vitest --run` → **4337 passed / 4 failed / 33 skipped** (4374 total).
  - The 4 failures are exactly the 4 pre-existing workerd network failures from the baseline (sandbox cannot reach 127.0.0.1:7900). No new regressions.
  - Net gain vs baseline: +23 passing tests (4314 → 4337) from the new plugin + compose tests.
- `npx vitest --run --project main` (framework only) → **3375 passed / 0 failed / 26 skipped** (3401 total) on the latest run; flaky compress streaming test passed this time.

### Status
- ✅ Subtask 2 complete: dependency-aware plugin middleware system implemented, registration-time cycle detection, request-time topological sort, missing-dep error reporting, backward-compatible fast path, type-safe `definePlugin` helper exported, full coverage tests added, 0 regressions.

---

## Subtask 3 (type-safe context-merging system) — COMPLETED

### Goal
Make `c.get('user')` typed automatically when a downstream plugin declares `dependsOn: ['auth']`, with no manual generics. Implemented via TypeScript module augmentation + conditional types — zero runtime cost.

### Files modified
- `src/types.ts` — appended (new section "Plugin Type Registry"):
  - `interface HonoPluginRegistry {}` — module-augmentable, keyed by plugin name → provided variables map.
  - `type ProvidesOf<Name>` — registry lookup with `{}` fallback for unregistered names (graceful degradation).
  - `type MergeProvides<Deps>` — tuple-recursive intersection of `ProvidesOf` over a `readonly string[]` of dep names.
  - `type PluginEnv<Deps, Provides, Base>` — builds the `Env` seen inside a plugin handler: `Base.Variables & MergeProvides<Deps> & Provides` (Bindings preserved).
- `src/plugin.ts` — `definePlugin` is now generic over `<Provides, Deps, Base, P>` (with `const Deps`), so the handler param is typed `Context<PluginEnv<Deps, Provides, Base>, P>`. Added `provides?: Provides` option (purely a type carrier, runtime ignored). Re-exports `HonoPluginRegistry` type for ergonomic imports. No runtime behaviour change — same wrapped delegating arrow + same two metadata properties.
- `src/index.ts` — already re-exports `definePlugin`; no change needed (type augmentation `declare module 'hono'` works through the public entry).

### Files added
- `src/plugin-types.test-d.ts` (≈170 LOC) — compile-time-only type tests using `expectTypeOf` from vitest. NOT run by vitest at runtime (filename pattern excluded), but type-checked by `tsc --noEmit -p tsconfig.spec.json`. Covers: `ProvidesOf` registered + fallback, `MergeProvides` empty/single/multi, `PluginEnv` merging, `definePlugin` handler-context inference for own-provides / single-dep / multi-dep / combined, graceful unregistered-dep handling, registry augmentability check.

### Files extended
- `src/types.test.ts` — appended a `Plugin type registry` describe + a `definePlugin handler context inference` describe (9 new runtime tests using `expectTypeOf` + `Expect<Equal<>>` patterns already used in the file). Also exercises the runtime invariant that `definePlugin` only attaches the two metadata properties (no extra closures / wrappers).

### Design notes
- **Augmentable registry pattern**: chosen over a "global plugin map type parameter on Hono" because Hono is already heavily generic and threading a plugin-map type through every `app.use(...)` overload would be invasive AND would still require manual generic declarations at every plugin boundary. Module augmentation matches the existing `ContextVariableMap` pattern in `context.ts`, so users who already augment `ContextVariableMap` will find this familiar.
- **Graceful fallback**: `ProvidesOf<UnknownName>` resolves to `{}` rather than `never` so depending on a not-yet-augmented plugin doesn't break the build. Users get auto-completion only after augmenting; otherwise the system silently degrades to the existing untyped behaviour.
- **No transitive walk at the type level**: `MergeProvides` only walks the immediate `dependsOn` tuple — NOT the transitive deps' deps. The convention is that the registry entry for a plugin should already include everything that plugin guarantees (the plugin author can intersect upstream provides into their registry entry if they want to re-export them). This keeps the type-level work O(deps.length), avoids deep recursion / circularity, and also matches user intuition: "I depend on `auth`, so I get `auth`'s provides — not `auth`'s deps' provides as well, unless `auth` chose to re-export them."
- **`const Deps`**: the `definePlugin` generic uses `const Deps extends readonly string[]` so callers can pass `dependsOn: ['auth']` without `as const` and TypeScript still infers the literal-tuple type.
- **Zero runtime cost**: confirmed — the new types contribute nothing to the emitted JS. `definePlugin` runtime behaviour is unchanged from subtask 2 (one delegating closure + two `Object.defineProperty` calls).

### Verification
- `npx tsc --noEmit -p tsconfig.spec.json` → **PASS** (~37s).
- `npx vitest --run src/types.test.ts src/plugin.test.ts src/compose.test.ts` → **175 tests pass / 0 fail**.
- `npx vitest --run` (full suite) → **4346 passed / 4 failed / 33 skipped** out of 4383. The 4 failures are exactly the 4 pre-existing workerd network failures from baseline (sandbox cannot reach 127.0.0.1:7900). **0 regressions.** Net gain vs subtask-2 result: +9 new passing tests (the `Plugin type registry` + `definePlugin handler context inference` runtime checks in `types.test.ts`).

### Status
- ✅ Subtask 3 complete: type-safe context merging via `HonoPluginRegistry` module augmentation + `ProvidesOf` / `MergeProvides` / `PluginEnv` conditional types. `definePlugin` automatically infers `c.get('user')` typing from declared `dependsOn`. Compile-time-only tests in `src/plugin-types.test-d.ts`; runtime + type tests in `src/types.test.ts`. All baseline tests still green; tsc clean.

---

## Subtask 4 (OpenTelemetry middleware) — COMPLETED

### Files added
- `src/middleware/otel/index.ts` (≈210 LOC) — `otel({ serviceName, tracer? })` middleware, `__resetOtelForTests`, `isOtelEnabled`, structural `OtelSpan`/`OtelTracer` types, `_otelEnabled` flag export.
- `src/middleware/otel/otel.test.ts` (≈190 LOC, 8 tests) — stub-tracer assertions for `hono.request` / `hono.route_match` / `hono.middleware:<name>` span names and attributes (`http.method`, `http.route`, `http.status_code`), exception recording, otel-self non-wrapping, graceful no-op when `@opentelemetry/api` absent, sentinel test that the compose hook remains `null` when `otel()` is not used, and a source-level grep that `src/hono-base.ts` contains no reference to `@opentelemetry/api` or `otel`.

### Files modified
- `src/compose.ts` — added a module-level `let otelHooks: ComposeOtelHooks | null = null` plus `__setComposeOtelHooks` / `__getComposeOtelHooks`. The dispatcher adds a single `if (otelHooks !== null)` guard around each handler invocation; when null the original call path is taken (no extra allocation / no try/catch introduced). When non-null, each step is wrapped via `otelHooks.wrap(name, handler, ctx, invoke)`.
- `package.json` — added `@opentelemetry/api` as **peerDependency** (with `peerDependenciesMeta.optional=true`) and as `optionalDependencies`. No runtime import is added anywhere outside `src/middleware/otel/index.ts`, where it is loaded lazily via an indirect `require('@opentelemetry/api')` guarded by `try/catch`.

### Zero-overhead guarantees (verified by tests)
- `src/hono-base.ts` contains zero references to `@opentelemetry/api` *or* the string `otel` — asserted in the test suite via `readFileSync` + `not.toContain`.
- `__getComposeOtelHooks()` returns `null` for any app that never calls `otel()`, even after serving requests — asserted in the "dispatcher path unchanged" sentinel test.
- The only cost on the non-otel hot path is a single pointer-equality check (`otelHooks !== null`) per dispatch step. No try/catch is introduced by OTel (the existing `try/catch` inside `dispatch()` was already there for framework `onError` handling).

### What `otel()` does
1. Resolves a tracer: uses `opts.tracer` if supplied, else lazily `require('@opentelemetry/api').trace.getTracer(opts.serviceName)`, else returns a no-op middleware (keeps the hook uninstalled).
2. On first successful call, installs a `ComposeOtelHooks` object via `__setComposeOtelHooks`. Subsequent calls are idempotent — the hook reference is not replaced.
3. Sets the global `_otelEnabled` flag.
4. Returns a middleware that opens a `hono.request` root span (http.method attribute), a short `hono.route_match` child span, awaits `next()`, and after completion fills `http.route` (from `c.req.matchedRoutes`) + `http.status_code` attributes and records `c.error` as an exception if the handler threw. The middleware carries a `pluginName === '__hono_otel_root__'` tag so the compose wrapper skips creating a redundant `hono.middleware:` span for it.

### Test results
- `npx vitest --run --coverage=false src/middleware/otel/otel.test.ts` → **8 passed** (the stderr trace from the "records exceptions" test is expected — it is the uncaught-handler error bubbling through compose's onError before being surfaced on the span).
- Full suite (`npx vitest --run --coverage=false`) → **4354 passed, 4 failed, 33 skipped** across 146 test files. The 4 failures are the pre-existing workerd network failures from the baseline (wrangler dev on 127.0.0.1:7900 unreachable in the sandbox) — **0 regressions**, and **+40 net new passing tests** vs baseline (4314 → 4354) across this subtask + the two prior subtasks.
- `npx tsc --noEmit -p tsconfig.spec.json` → **clean**.

## Status
- ✅ All four subtasks complete: plugin/dependency middleware system, type-safe context merging, OpenTelemetry middleware with zero overhead, all 4314 baseline tests still green + 40 new tests added.

---

## Final integration & verification pass — COMPLETED ✅

### (a) Full test suite
- `npx vitest --run` → **4354 passed / 4 failed / 33 skipped** (4391 total, 145 of 146 test files passed).
- The 4 failures are **exactly** the pre-existing workerd-network failures recorded in the baseline (sandbox cannot reach wrangler dev on 127.0.0.1:7900). **0 regressions.**
- Net gain vs baseline: **+40 passing tests** (4314 → 4354) from plugin, compose, plugin-types, and otel test additions.
- `npx vitest --run --project main` (framework only) → **3392 passed / 0 failed / 26 skipped** — fully clean for the core framework.

### (b) `tsc --noEmit`
- `npx tsc --noEmit -p tsconfig.spec.json` → **PASS** (exit 0, ~7–34s).

### (c) Lint
- `npx eslint src runtime-tests build perf-measures benchmarks` → **0 errors, 55 warnings** (warnings are all `@typescript-eslint/no-explicit-any` in existing test helpers + new test files, matching the project's prior warning profile).
- Minor fixes applied during this pass:
  - `src/plugin.ts`: removed two obsolete `eslint-disable-next-line @typescript-eslint/ban-types` comments (rule was renamed in the flat config).
  - Auto-fix pass reordered imports in `src/hono-base.ts`, `src/middleware/otel/index.ts`, `src/middleware/otel/otel.test.ts`, `src/types.test.ts` and converted inline `type` specifiers to top-level type-only imports.
  - `src/middleware/otel/index.ts`: prefixed unused `handler`/`context` params of `ComposeOtelHooks.wrap` with `_` to satisfy the TS 6133 check surfaced by the dts-only build.

### (d) Build
- `bun run build` → **PASS** (exit 0). All 169+ output files emitted to `dist/` (ESM + CJS + types). `publint` warning about `.mts` types-condition is pre-existing and unrelated to this task.

### (e) Docs
- Added `docs/PLUGIN_AND_OTEL.md` (~220 lines) covering: plugin API (`definePlugin`), `dependsOn`, cycle/missing-dep error semantics, type-safe context merging with `HonoPluginRegistry`/`MergeProvides`, and the `otel()` middleware (usage, span names, attributes, options, zero-overhead proof, optional dependency).

### (f) Files changed / added

**Added:**
- `src/plugin.ts` — `definePlugin`, `isPlugin`, `findDependencyCycle`, `topoSortPlugins`, `PluginDependencyError`, `HonoPluginRegistry` augmentation surface.
- `src/plugin.test.ts` — 19 tests (topo sort, cycle/missing-dep, Hono integration, backward compat).
- `src/plugin-types.test-d.ts` — compile-time type inference tests (`expectTypeOf`).
- `src/middleware/otel/index.ts` — `otel({ serviceName, tracer? })` middleware + compose-hook installer.
- `src/middleware/otel/otel.test.ts` — 8 tests including source-grep zero-overhead assertion.
- `docs/PLUGIN_AND_OTEL.md` — feature documentation.

**Modified:**
- `src/compose.ts` — added `sortMiddlewareWithPlugins` (fast-path no-op for legacy chains) and `__setComposeOtelHooks`/`__getComposeOtelHooks` + single `if (otelHooks !== null)` guard around each handler invocation.
- `src/hono-base.ts` — imports from `./plugin`, per-app `#pluginGraph`, `#registerPluginIfAny`, registration-time cycle detection (rolls back on throw). **No reference to `@opentelemetry/api` or `otel`** (asserted by test).
- `src/types.ts` — added `HonoPluginRegistry` module-augmentable interface, `ProvidesOf`, `MergeProvides`, `PluginEnv`. Made plugin-handler context auto-infer `Variables`.
- `src/index.ts` — re-exports `definePlugin`, `DefinePluginOptions`, `PluginHandler`, `PluginDependencyError`.
- `src/context.ts` — minor generic widening to cooperate with inferred `Variables`.
- `src/compose.test.ts` — +3 tests (plugin reorder, fast-path identity, plain-middleware barrier).
- `src/types.test.ts` — added runtime+type tests for context merging.
- `package.json` — `@opentelemetry/api` added as both `peerDependency` (`peerDependenciesMeta: { optional: true }`) and `optionalDependency`.

### Regressions
**None.** All 4314 originally-passing tests still pass; the only 4 failing tests are the pre-existing workerd-network failures documented in the baseline.

### Status
✅ **Task complete.** All four original requirements satisfied:
1. Dependency-declaring plugin middleware with topo sort + cycle detection + clean error reporting.
2. Built-in OpenTelemetry tracing with **proven zero overhead** when not enabled; one-line opt-in via `app.use(otel({ serviceName: 'my-app' }))`.
3. Type-safe `c.get()` inference across plugin dependencies with no manual generics.
4. All 4314 pre-existing tests still pass; **+40** new tests added and passing.
