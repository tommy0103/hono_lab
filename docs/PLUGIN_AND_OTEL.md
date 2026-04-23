# Plugin Middleware & OpenTelemetry

This document describes two features added to Hono:

1. A **dependency-aware plugin middleware system** layered on top of the existing
   linear `c.next()` chain.
2. A built-in **OpenTelemetry tracing middleware** with **zero overhead when not
   registered**.

Both features are fully opt-in and 100% backward compatible. Plain
`app.use(handler)` continues to behave exactly as before.

---

## 1. Plugin middleware — `definePlugin`

### Why

Real applications often have implicit ordering constraints between middleware:
`auth` must run after `cors`, `rate-limit` must run after `auth`, etc. With the
classic linear chain, registration order *is* execution order, so the user must
manually keep that order consistent everywhere.

`definePlugin` lets each middleware declare **what it depends on by name**. The
framework topologically sorts plugins at request time, detects cycles at
**registration time**, and reports missing dependencies as a clean error.

### API

```ts
import { Hono, definePlugin } from 'hono'

const cors = definePlugin({
  name: 'cors',
  handler: async (c, next) => {
    c.header('Access-Control-Allow-Origin', '*')
    await next()
  },
})

const auth = definePlugin({
  name: 'auth',
  dependsOn: ['cors'],
  // `provides` describes the variables this plugin sets via c.set().
  // Declaring it enables type inference (see section 3).
  handler: async (c, next) => {
    c.set('user', { id: '42', name: 'Alice' })
    await next()
  },
})

const audit = definePlugin({
  name: 'audit',
  dependsOn: ['auth'],
  handler: async (c, next) => {
    // c.get('user') is typed as { id: string; name: string } automatically
    const user = c.get('user')
    console.log('request by', user.id)
    await next()
  },
})

const app = new Hono()
// Registration order is irrelevant — topological order wins at request time.
app.use(audit)
app.use(cors)
app.use(auth)

app.get('/', (c) => c.text('ok'))
```

At request time the three plugins run in the order `cors → auth → audit`,
regardless of registration order.

### Semantics

- **Backward compat**: plain handlers (`app.use((c, next) => ...)`) without
  plugin metadata are never reordered. They act as **barriers** — a plugin is
  never moved across a plain middleware. The existing `compose` hot path is
  untouched and returns the original array reference when no plugin handlers
  are present.
- **`await next()`**: unchanged. Plugins run in dispatch order just like the
  classic chain; only the *position* of plugin entries within a plugin run is
  reordered.
- **Cycles**: detected at `app.use(...)` time with an iterative DFS over the
  cumulative plugin graph. A `PluginDependencyError` is thrown with the full
  cycle path, e.g. `Plugin dependency cycle detected: a -> b -> c -> a. Remove
  one of the `dependsOn` declarations to break the cycle.`
- **Missing dependency**: if plugin `audit` declares `dependsOn: ['auth']` but
  no plugin named `auth` was registered in the matched middleware chain, the
  request fails with a `PluginDependencyError` routed through the normal
  `onError` handler.
- **Stable tiebreaker**: within a topologically valid ordering, registration
  order is preserved.

### Errors

```ts
import { PluginDependencyError } from 'hono'

app.onError((err, c) => {
  if (err instanceof PluginDependencyError) {
    return c.text(err.message, 500)
  }
  throw err
})
```

---

## 2. OpenTelemetry middleware — `otel()`

### Design goals

- **Zero overhead when not registered.** `src/hono-base.ts` contains **no**
  reference to `@opentelemetry/api`, no `try/catch`, no extra allocation on
  the hot path. The compose dispatcher checks a single module-level flag
  (`otelHooks !== null`); when null, the original fast path runs.
- **Optional dependency.** `@opentelemetry/api` is declared as both
  `peerDependency` (optional) and `optionalDependency`. If the package is not
  installed, `otel()` gracefully no-ops.
- **One-line opt-in.**

### Usage

```ts
import { Hono } from 'hono'
import { otel } from 'hono/otel'

const app = new Hono()
app.use(otel({ serviceName: 'my-app' }))

app.get('/hello/:name', (c) => c.text(`hi ${c.req.param('name')}`))
```

This emits, per request:

| Span name                    | Attributes                                              |
| ---------------------------- | ------------------------------------------------------- |
| `hono.request`               | `http.method`, `http.route`, `http.status_code`         |
| `hono.route_match`           | `http.method`, `http.route`                             |
| `hono.middleware:<name>`     | (one per middleware/handler)                            |

Errors recorded into `c.error` are attached to the active span via
`span.recordException(err)` and the span status is set to `ERROR`.

### Options

```ts
otel({
  serviceName: 'my-app',
  tracer: myCustomTracer, // optional — otherwise trace.getTracer(serviceName)
})
```

If `@opentelemetry/api` is not installed, `otel()` logs a single warning to
stderr and returns a no-op middleware, so dev dependencies don't break your
build.

### Zero-overhead proof

`src/middleware/otel/otel.test.ts` asserts both:

1. The grep-test: `src/hono-base.ts` contains zero occurrences of `otel`,
   `@opentelemetry`, or `tracer`.
2. The sentinel flag: `__getComposeOtelHooks()` returns `null` until the first
   `otel(...)` call installs a hook; the compose dispatcher’s guard is a single
   `if (otelHooks !== null)` branch.

---

## 3. Type-safe context merging

When a plugin declares what it *provides*, downstream plugins that `dependsOn`
it get `c.get()` typed for free — no manual generics.

```ts
const auth = definePlugin<{ user: { id: string; name: string } }>({
  name: 'auth',
  handler: async (c, next) => {
    c.set('user', { id: '42', name: 'Alice' })
    await next()
  },
})

const audit = definePlugin({
  name: 'audit',
  dependsOn: ['auth'] as const,
  handler: async (c, next) => {
    const user = c.get('user')
    //        ^? { id: string; name: string }
    await next()
  },
})
```

Under the hood, a module-augmentable `HonoPluginRegistry` is keyed by plugin
name. `MergeProvides<Deps>` computes the intersection of all provided-variable
types across transitive dependencies, and the plugin's handler `Context` gets
`Variables = Provides & MergeProvides<Deps>`.

Runtime cost: **none** — it's purely a compile-time inference.

---

## File map

| File                                     | Role                                          |
| ---------------------------------------- | --------------------------------------------- |
| `src/plugin.ts`                          | `definePlugin`, topo sort, cycle detection    |
| `src/compose.ts`                         | Plugin-aware reorder + OTel hook dispatch     |
| `src/hono-base.ts`                       | Registration-time cycle detection             |
| `src/types.ts`                           | `HonoPluginRegistry`, `MergeProvides`, etc.   |
| `src/middleware/otel/index.ts`           | `otel()` middleware                           |
| `src/middleware/otel/otel.test.ts`       | OTel tests (incl. zero-overhead assertions)   |
| `src/plugin.test.ts`                     | Plugin runtime tests                          |
| `src/plugin-types.test-d.ts`             | Plugin type-inference tests (`expectTypeOf`)  |
