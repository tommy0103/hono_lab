# Coding Agent Demo: Architecture-Level Refactoring of Hono

This repository demonstrates a coding agent performing a complex, architecture-level refactoring task on [Hono](https://github.com/honojs/hono) — a real-world web framework with 4300+ tests and 50k+ lines of code.

## The Task

A single prompt was given to the agent. No follow-up instructions were provided.

> **Prompt:**
> 为 Hono 添加完整的 OpenTelemetry 可观测性支持，并将中间件系统重构为支持依赖声明的插件架构
>
> 1. 重构中间件系统：将现有的线性 `c.next()` 中间件链重构为支持"依赖声明"的插件系统。每个中间件可以声明 `dependsOn: ['cors', 'auth']`，框架自动拓扑排序并按依赖顺序执行。需要处理循环依赖检测和错误报告。
> 2. 内置 OpenTelemetry tracing：在路由匹配、中间件执行、请求/响应生命周期中自动注入 span。必须做到零开销（未启用时无性能损耗），通过 `app.use(otel({ serviceName: 'my-app' }))` 一行启用。
> 3. 类型安全的中间件上下文合并：重构 Context 类型系统，使得当中间件 A 声明依赖中间件 B 时，`c.get()` 能自动推导出 B 注入的类型，无需手动泛型标注。
> 4. 所有现有测试必须通过（4300+ 个），并为新功能添加测试。

## What the Agent Produced

**~2,200 lines of new code across 14 files, in ~30 minutes, fully autonomous.**

### New Features Implemented

**Plugin Middleware System** (`src/plugin.ts`)
- `definePlugin({ name, dependsOn, handler })` API for dependency-aware middleware
- Topological sorting via stable Kahn's algorithm — dependencies execute before dependents
- Registration-time cycle detection using iterative DFS (no stack overflow risk)
- Plain middleware acts as barriers — backward compatible with existing linear chains
- Missing dependency errors reported at request-dispatch time through `onError`

**OpenTelemetry Middleware** (`src/middleware/otel/index.ts`)
- `app.use(otel({ serviceName: 'my-app' }))` — one line to enable
- Zero overhead when not registered: a single `let` pointer + null check per dispatch step
- `hono.request`, `hono.route_match`, `hono.middleware:<name>` spans with `http.method`, `http.route`, `http.status_code` attributes
- `@opentelemetry/api` is optional — graceful no-op if not installed
- `hono-base.ts` contains zero references to `@opentelemetry/api` (asserted by test)

**Type-Safe Context Merging** (`src/types.ts`)
- `HonoPluginRegistry` module augmentation interface
- `PluginEnv<Deps, Provides, Base>` conditional types
- `c.get('user')` auto-typed when `dependsOn: ['auth']` is declared — no manual generics

### Test Results (Agent's Environment)
- **4354 passed** / 4 failed (pre-existing workerd network issues) / 33 skipped
- **+40 new tests** added and passing
- `tsc --noEmit` clean, ESLint clean, build passes

## Adversarial Evaluation

After the agent completed its work, a separate evaluator pass was run to stress-test edge cases. **25 adversarial tests** were written, targeting boundary conditions and cross-module interactions.

### Bugs Found

| Bug | Severity | Description |
|-----|----------|-------------|
| Duplicate plugin names | Medium | Two plugins with `name: 'a'` cause a false "cycle detected" error. `topoSortPlugins` deduplicates via `byName` map but compares output count against the original array length. (`src/plugin.ts:325`) |
| OTel span name loss | Medium | `definePlugin` wraps the handler in an anonymous arrow function (`src/plugin.ts:142`), so `Function.name` is empty. The OTel hook reads `handler.name` instead of the `PLUGIN_NAME` metadata property — all plugin spans show as `hono.middleware:wrapped` instead of their real names. |
| Test environment mismatch | Low | One existing test assumes `@opentelemetry/api` is not installed, but `package.json` declares it as `optionalDependencies`, so `bun install` installs it. Not a code bug — a test premise contradiction. |

### What This Tells Us

The agent's core logic is correct — topological sorting, cycle detection, zero-overhead OTel, type inference all work. The bugs are at **module seams**: where `plugin.ts` meets `otel/index.ts`, the anonymous wrapper drops the name that OTel needs. Each module is internally consistent, but the cross-module contract wasn't validated.

This is a structural weakness of step-by-step agent execution: **each step is locally optimal, but there's no cross-module review after the final step.**

## Why This Matters

Most coding agent demos show small tasks: fix a button, add a CRUD endpoint, write a unit test. This demo is different:

- **Real codebase** — Hono has 50k+ LOC, complex type system, multiple router implementations
- **Architecture-level changes** — not a patch, but a system redesign touching the core dispatch loop
- **Hard constraints** — 4300+ existing tests must not break, zero-overhead performance requirement, TypeScript type-level programming
- **Cross-cutting concerns** — plugin system, OTel instrumentation, and type inference must all work together

A human developer would spend **1-2 days** on this task. The agent produced a reviewable first draft in **30 minutes**. With 10 minutes of human review to catch the 2 seam bugs, total time is under 1 hour.

**The agent doesn't need to be perfect. It needs to produce a high-quality first draft that's cheaper to review than to write from scratch.** This demo shows it can do exactly that for architecture-level work, not just trivial tasks.

## Repository Structure

```
src/
├── plugin.ts                    # Plugin system: definePlugin, topoSort, cycle detection
├── plugin.test.ts               # 19 tests for plugin system
├── plugin-types.test-d.ts       # Compile-time type inference tests
├── compose.ts                   # Modified: plugin sorting + OTel hook point
├── compose.test.ts              # Extended: +3 plugin integration tests
├── hono-base.ts                 # Modified: registration-time cycle detection
├── types.ts                     # Extended: HonoPluginRegistry, PluginEnv types
├── types.test.ts                # Extended: +9 type-safety runtime tests
├── index.ts                     # Extended: re-exports definePlugin
├── adversarial.test.ts          # 25 adversarial/edge-case tests (evaluator)
└── middleware/
    └── otel/
        ├── index.ts             # OTel middleware + compose hook installer
        └── otel.test.ts         # 8 tests including zero-overhead assertions
```

## Running

```bash
bun install
bun vitest --run                              # Full suite
bun vitest --run src/adversarial.test.ts      # Adversarial tests only
bun vitest --run src/plugin.test.ts src/compose.test.ts src/middleware/otel/otel.test.ts  # New feature tests
```

## License

Distributed under the MIT License. Based on [Hono](https://github.com/honojs/hono) by Yusuke Wada.
