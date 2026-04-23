/**
 * @module
 * Plugin / dependency-aware middleware support.
 *
 * A "plugin" is a `MiddlewareHandler` that carries metadata identifying it by
 * name and (optionally) declaring other plugin names it depends on. Plain
 * middleware (no metadata) is unaffected — the framework continues to compose
 * them in registration order using the linear `next()` chain.
 *
 * Use {@link definePlugin} to create a plugin handler. The framework groups
 * consecutive plugin handlers in the matched middleware chain for a request,
 * topologically sorts them so dependencies execute first, then composes the
 * resulting list with normal `await next()` semantics.
 *
 * ## Type-safe dependency-aware Context
 *
 * `definePlugin` is generic over `{ provides; dependsOn; env }`. The handler's
 * `Context` type automatically merges:
 *   - the plugin's own `provides` map (if any), and
 *   - the `provides` of every declared dependency (looked up via the
 *     module-augmentable {@link HonoPluginRegistry} interface).
 *
 * So `c.get('user')` is typed without manual generics whenever the upstream
 * plugin's registry entry has been augmented. Augmentation is purely
 * compile-time; there is no runtime cost.
 */

import type { Context } from './context'
import type {
  Env,
  BlankEnv,
  HonoPluginRegistry,
  MiddlewareHandler,
  Next,
  PluginEnv,
} from './types'

/**
 * Property name used to tag a middleware handler with its plugin id. We
 * intentionally avoid using `Function.prototype.name` (which is non-writable
 * on arrow functions in some engines and is typically derived from the source
 * declaration) and instead attach explicit own properties.
 */
export const PLUGIN_NAME = '__honoPluginName' as const
export const PLUGIN_DEPENDS_ON = '__honoPluginDependsOn' as const

/**
 * A `MiddlewareHandler` that carries plugin metadata.
 *
 * The generic `E` reflects the *merged* environment seen inside the handler
 * (own `provides` + transitive deps' provides), so that when the value is
 * later passed to `app.use(...)` the framework continues to receive a normal
 * `MiddlewareHandler`.
 */
// eslint-disable-next-line @typescript-eslint/no-explicit-any
export interface PluginHandler<E extends Env = any, P extends string = any>
  extends MiddlewareHandler<E, P> {
  [PLUGIN_NAME]: string
  [PLUGIN_DEPENDS_ON]: readonly string[]
}

/**
 * Options for {@link definePlugin}. `Provides` is the map of variables this
 * plugin injects; `Deps` is the tuple of plugin names this plugin depends on.
 * Both default to "no provides / no deps" so legacy two-arg plugins still work.
 */
export interface DefinePluginOptions<
  Provides extends object = {},
  Deps extends readonly string[] = readonly [],
  Base extends Env = BlankEnv,
  P extends string = string,
> {
  name: string
  dependsOn?: Deps
  /**
   * Optional declaration of the variables this plugin injects via `c.set(...)`.
   * Used purely at the type level to enforce that the handler's `c.set` calls
   * are well-typed. The runtime value is ignored — pass
   * `undefined as unknown as { user: User }` or use the type parameter form
   * `definePlugin<{ provides: { user: User } }>({ ... })` instead.
   */
  provides?: Provides
  handler: (c: Context<PluginEnv<Deps, Provides, Base>, P>, next: Next) => Promise<void | Response>
}

/**
 * Create a plugin-form middleware handler. The returned function behaves
 * identically to the supplied `handler` but carries metadata that the Hono
 * dispatcher uses to topologically sort middleware.
 *
 * The handler's `Context` is automatically typed with the merged `Variables`
 * map of all declared dependencies (looked up via {@link HonoPluginRegistry}),
 * so `c.get('user')` is typed without per-call generics.
 *
 * @example
 * ```ts
 * declare module 'hono' {
 *   interface HonoPluginRegistry {
 *     auth: { user: { id: string } }
 *   }
 * }
 *
 * const auth = definePlugin({
 *   name: 'auth',
 *   provides: undefined as unknown as { user: { id: string } },
 *   async handler(c, next) {
 *     c.set('user', { id: '1' })
 *     await next()
 *   },
 * })
 *
 * const protected_ = definePlugin({
 *   name: 'protected',
 *   dependsOn: ['auth'] as const,
 *   handler: (c) => c.json(c.get('user')), // user: { id: string }
 * })
 * ```
 */
export function definePlugin<
  Provides extends object = {},
  const Deps extends readonly string[] = readonly [],
  Base extends Env = BlankEnv,
  P extends string = string,
>(
  options: DefinePluginOptions<Provides, Deps, Base, P>
): PluginHandler<PluginEnv<Deps, Provides, Base>, P> {
  if (!options || typeof options.name !== 'string' || options.name.length === 0) {
    throw new Error('definePlugin: `name` is required and must be a non-empty string')
  }
  if (typeof options.handler !== 'function') {
    throw new Error(`definePlugin(${options.name}): \`handler\` must be a function`)
  }
  const deps = options.dependsOn ? [...options.dependsOn] : []
  for (const d of deps) {
    if (typeof d !== 'string' || d.length === 0) {
      throw new Error(
        `definePlugin(${options.name}): \`dependsOn\` must be an array of non-empty strings`
      )
    }
  }
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const wrapped = ((c: any, next: any) => options.handler(c, next)) as PluginHandler<
    PluginEnv<Deps, Provides, Base>,
    P
  >
  Object.defineProperty(wrapped, PLUGIN_NAME, { value: options.name, enumerable: true })
  Object.defineProperty(wrapped, PLUGIN_DEPENDS_ON, { value: deps, enumerable: true })
  return wrapped
}

/**
 * Type guard — returns true if the supplied function carries plugin metadata.
 */
// eslint-disable-next-line @typescript-eslint/no-explicit-any
export function isPlugin(fn: unknown): fn is PluginHandler<any, any> {
  return (
    typeof fn === 'function' &&
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    typeof (fn as any)[PLUGIN_NAME] === 'string' &&
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    Array.isArray((fn as any)[PLUGIN_DEPENDS_ON])
  )
}

export function getPluginName(fn: Function): string | undefined {
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  return (fn as any)[PLUGIN_NAME]
}

export function getPluginDependsOn(fn: Function): readonly string[] {
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  return (fn as any)[PLUGIN_DEPENDS_ON] ?? []
}

/**
 * Detect a cycle in a plugin dependency graph. The graph is a map from plugin
 * name to its declared dependencies. Returns `null` if no cycle exists, or an
 * ordered array of names representing the cycle (first === last) if one does.
 *
 * The detection uses iterative DFS with a recursion stack so it's safe for
 * large graphs and avoids growing the JS call stack.
 */
export function findDependencyCycle(graph: Map<string, readonly string[]>): string[] | null {
  const WHITE = 0
  const GRAY = 1
  const BLACK = 2
  const color = new Map<string, number>()
  for (const k of graph.keys()) {
    color.set(k, WHITE)
  }

  // We track parent pointers to reconstruct cycles when encountered.
  const parent = new Map<string, string | null>()

  for (const start of graph.keys()) {
    if (color.get(start) !== WHITE) {
      continue
    }
    // Iterative DFS using a stack of [node, depIndex].
    const stack: Array<{ node: string; i: number }> = [{ node: start, i: 0 }]
    color.set(start, GRAY)
    parent.set(start, null)

    while (stack.length > 0) {
      const frame = stack[stack.length - 1]
      const deps = graph.get(frame.node) ?? []
      if (frame.i >= deps.length) {
        color.set(frame.node, BLACK)
        stack.pop()
        continue
      }
      const next = deps[frame.i++]
      // Skip dependencies that aren't part of this graph — those are
      // "missing" deps and reported separately by the caller. They cannot
      // participate in a cycle by definition (no outgoing edges tracked).
      if (!graph.has(next)) {
        continue
      }
      const c = color.get(next)
      if (c === GRAY) {
        // Found a back edge — reconstruct the cycle.
        const cycle: string[] = [next]
        let cur: string | null | undefined = frame.node
        while (cur && cur !== next) {
          cycle.push(cur)
          cur = parent.get(cur) ?? null
        }
        cycle.push(next)
        cycle.reverse()
        return cycle
      }
      if (c === WHITE) {
        color.set(next, GRAY)
        parent.set(next, frame.node)
        stack.push({ node: next, i: 0 })
      }
    }
  }
  return null
}

/**
 * Topologically sort a list of plugins so that each plugin appears after all
 * of its declared dependencies (Kahn's algorithm). Plugins not depended upon
 * by anything retain their original relative order (stable sort).
 *
 * Throws an Error tagged with `name = 'PluginDependencyError'` if a declared
 * dependency is missing from `plugins`.
 *
 * Note: cycles are not re-checked here — they're caught at registration time.
 * If somehow one slips through (e.g. user mutated `dependsOn`), Kahn's
 * algorithm will leave nodes unsorted and we throw a cycle error as a guard.
 */
export function topoSortPlugins<T extends { name: string; dependsOn: readonly string[] }>(
  plugins: T[]
): T[] {
  // NOTE: even single-element lists must be validated, otherwise a plugin
  // with an unmet `dependsOn` would silently pass through.
  if (plugins.length === 0) {
    return []
  }
  const byName = new Map<string, T>()
  for (const p of plugins) {
    byName.set(p.name, p)
  }
  const indexOf = new Map<string, number>()
  plugins.forEach((p, i) => indexOf.set(p.name, i))

  // Build adjacency + in-degree.
  const inDegree = new Map<string, number>()
  const adj = new Map<string, string[]>()
  for (const p of plugins) {
    inDegree.set(p.name, inDegree.get(p.name) ?? 0)
    adj.set(p.name, adj.get(p.name) ?? [])
  }
  for (const p of plugins) {
    for (const dep of p.dependsOn) {
      if (!byName.has(dep)) {
        const err = new Error(
          `Plugin "${p.name}" declares dependency on "${dep}", but no plugin with that ` +
            `name is registered in the matched middleware chain. Make sure to register ` +
            `the "${dep}" plugin (e.g. via app.use(...)) before any route that uses "${p.name}".`
        )
        err.name = 'PluginDependencyError'
        throw err
      }
      adj.get(dep)!.push(p.name)
      inDegree.set(p.name, (inDegree.get(p.name) ?? 0) + 1)
    }
  }

  // Stable Kahn's: ready queue ordered by original index.
  const ready: string[] = []
  for (const [name, deg] of inDegree) {
    if (deg === 0) {
      ready.push(name)
    }
  }
  ready.sort((a, b) => (indexOf.get(a)! - indexOf.get(b)!))

  const out: T[] = []
  while (ready.length > 0) {
    const name = ready.shift()!
    out.push(byName.get(name)!)
    for (const child of adj.get(name) ?? []) {
      const d = (inDegree.get(child) ?? 0) - 1
      inDegree.set(child, d)
      if (d === 0) {
        let inserted = false
        const childIdx = indexOf.get(child)!
        for (let i = 0; i < ready.length; i++) {
          if (indexOf.get(ready[i])! > childIdx) {
            ready.splice(i, 0, child)
            inserted = true
            break
          }
        }
        if (!inserted) {
          ready.push(child)
        }
      }
    }
  }

  if (out.length !== plugins.length) {
    const remaining = plugins.filter((p) => !out.includes(p)).map((p) => p.name)
    const err = new Error(
      `Plugin dependency cycle detected at dispatch time among: ${remaining.join(', ')}`
    )
    err.name = 'PluginDependencyError'
    throw err
  }

  return out
}

// Re-export the registry type for convenience so users can do
// `import type { HonoPluginRegistry } from 'hono/plugin'` if they prefer.
export type { HonoPluginRegistry } from './types'
