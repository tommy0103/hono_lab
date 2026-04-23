import type { Context } from './context'
import { getPluginDependsOn, getPluginName, isPlugin, topoSortPlugins } from './plugin'
import type { Env, ErrorHandler, Next, NotFoundHandler } from './types'

/**
 * Dispatcher instrumentation hook. When `otelHooks` is `null` (the default),
 * the compose dispatcher runs on its original fast path with no extra
 * branches taken, no allocations, no try/catch added by OTel, and no
 * span creation. The `otel()` middleware flips this to a non-null hooks
 * object *once* on registration; from that point onward every
 * middleware/route invocation is wrapped via `hooks.wrap(...)`.
 *
 * This single module-level `let` (one pointer read + null-check per
 * dispatch step) is the entire "patch" performed by the OTel
 * integration — `hono-base.ts` does NOT import `@opentelemetry/api`
 * and contains no OTel code whatsoever.
 */
export interface ComposeOtelHooks {
  wrap: (
    handlerName: string,
    handler: Function,
    context: Context,
    invoke: () => Promise<unknown>
  ) => Promise<unknown>
}

let otelHooks: ComposeOtelHooks | null = null

/** Install (or clear) the OTel compose hook. Called by `otel()` middleware. */
export const __setComposeOtelHooks = (hooks: ComposeOtelHooks | null): void => {
  otelHooks = hooks
}
/** Read current hook — exported for tests / sentinel snapshotting. */
export const __getComposeOtelHooks = (): ComposeOtelHooks | null => otelHooks


/**
 * Reorder the matched middleware list so that any *plugin*-tagged handlers
 * (those created with `definePlugin`) appear after the plugins they depend
 * on.
 *
 * Plain (non-plugin) handlers act as **barriers** — their relative position
 * is never moved. We collect runs of consecutive plugin handlers between
 * barriers and topologically sort each run independently. This guarantees:
 *
 *   - Behaviour for chains containing only plain middleware is byte-for-byte
 *     identical to the legacy linear chain.
 *   - Plugins keep their original relative order if no `dependsOn` is set
 *     (stable sort), so registration order continues to matter as a
 *     tiebreaker.
 *
 * Returns the *same* array reference (untouched) when no plugin handlers
 * exist, so the zero-overhead invariant holds for non-plugin chains.
 */
const sortMiddlewareWithPlugins = (
  middleware: [[Function, unknown], unknown][] | [[Function]][]
// eslint-disable-next-line @typescript-eslint/no-explicit-any
): any[] => {
  // Fast path: scan for any plugin handler. If none, return as-is.
  let hasPlugin = false
  for (let i = 0; i < middleware.length; i++) {
    const m = middleware[i] as any
    if (m && m[0] && isPlugin(m[0][0])) {
      hasPlugin = true
      break
    }
  }
  if (!hasPlugin) {
    return middleware as any
  }

  const out: any[] = []
  let run: { entry: any; name: string; dependsOn: readonly string[] }[] = []

  const flushRun = () => {
    if (run.length === 0) {
      return
    }
    const sorted = topoSortPlugins(run)
    for (const p of sorted) {
      out.push(p.entry)
    }
    run = []
  }

  for (let i = 0; i < middleware.length; i++) {
    const entry = middleware[i] as any
    const handler = entry?.[0]?.[0]
    if (handler && isPlugin(handler)) {
      run.push({
        entry,
        name: getPluginName(handler) as string,
        dependsOn: getPluginDependsOn(handler),
      })
    } else {
      flushRun()
      out.push(entry)
    }
  }
  flushRun()
  return out
}

/**
 * Compose middleware functions into a single function based on `koa-compose` package.
 *
 * @template E - The environment type.
 *
 * @param {[[Function, unknown], unknown][] | [[Function]][]} middleware - An array of middleware functions and their corresponding parameters.
 * @param {ErrorHandler<E>} [onError] - An optional error handler function.
 * @param {NotFoundHandler<E>} [onNotFound] - An optional not-found handler function.
 *
 * @returns {(context: Context, next?: Next) => Promise<Context>} - A composed middleware function.
 */
export const compose = <E extends Env = Env>(
  middleware: [[Function, unknown], unknown][] | [[Function]][],
  onError?: ErrorHandler<E>,
  onNotFound?: NotFoundHandler<E>
): ((context: Context, next?: Next) => Promise<Context>) => {
  // Defer sorting until invocation so that any PluginDependencyError thrown
  // by the topological sort happens at request-dispatch time and gets routed
  // through the framework's onError handler (matching the semantics for any
  // other error thrown from middleware).
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  let ordered!: any[]
  let orderedReady = false
  return (context, next) => {
    if (!orderedReady) {
      ordered = sortMiddlewareWithPlugins(middleware)
      orderedReady = true
    }
    let index = -1

    return dispatch(0)

    /**
     * Dispatch the middleware functions.
     *
     * @param {number} i - The current index in the middleware array.
     *
     * @returns {Promise<Context>} - A promise that resolves to the context.
     */
    async function dispatch(i: number): Promise<Context> {
      if (i <= index) {
        throw new Error('next() called multiple times')
      }
      index = i

      let res
      let isError = false
      let handler

      if (ordered[i]) {
        handler = ordered[i][0][0]
        context.req.routeIndex = i
      } else {
        handler = (i === ordered.length && next) || undefined
      }

      if (handler) {
        try {
          if (otelHooks !== null) {
            const name = (handler as { pluginName?: string }).pluginName ?? (handler as Function).name ?? 'anonymous'
            res = await otelHooks.wrap(name, handler, context, () => handler(context, () => dispatch(i + 1)))
          } else {
            res = await handler(context, () => dispatch(i + 1))
          }
        } catch (err) {
          if (err instanceof Error && onError) {
            context.error = err
            res = await onError(err, context)
            isError = true
          } else {
            throw err
          }
        }
      } else {
        if (context.finalized === false && onNotFound) {
          res = await onNotFound(context)
        }
      }

      if (res && (context.finalized === false || isError)) {
        context.res = res
      }
      return context
    }
  }
}
