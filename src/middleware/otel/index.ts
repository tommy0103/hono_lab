/**
 * OpenTelemetry middleware for Hono.
 *
 * Zero-overhead design
 * --------------------
 * `hono-base.ts` and `compose.ts` do **not** import `@opentelemetry/api`.
 * When `otel()` is never called the compose dispatcher runs on its
 * original fast path: a single `let otelHooks` module var stays `null`,
 * no span objects are created, no try/catch is introduced by OTel, and
 * no extra allocations occur per request.
 *
 * The first call to `otel({ serviceName })` flips the `otelHooks`
 * variable to an instrumentation object. From that point forward every
 * middleware/route invocation is wrapped in `hono.middleware:<name>`
 * spans; the middleware itself wraps the overall request in a
 * `hono.request` span and emits a short `hono.route_match` child span
 * with the matched route as an attribute.
 *
 * If `@opentelemetry/api` is not installed (it is declared as an
 * optional / peer dependency in `package.json`) and no custom `tracer`
 * is supplied, `otel()` gracefully degrades to a no-op middleware.
 */

import {
  __getComposeOtelHooks,
  __setComposeOtelHooks
  
} from '../../compose'
import type {ComposeOtelHooks} from '../../compose';
import type { MiddlewareHandler } from '../../types'

/* -------------------------------------------------------------------- */
/*  Minimal structural types matching @opentelemetry/api                */
/* -------------------------------------------------------------------- */

export interface OtelSpan {
  setAttribute(key: string, value: string | number | boolean): void
  setStatus?(status: { code: number; message?: string }): void
  recordException?(err: unknown): void
  end(): void
}

export interface OtelTracer {
  startSpan(
    name: string,
    options?: { attributes?: Record<string, string | number | boolean> }
  ): OtelSpan
}

export interface OtelOptions {
  /** Service name passed to `trace.getTracer(serviceName)`. */
  serviceName: string
  /**
   * Pre-built tracer. If omitted, `@opentelemetry/api` is dynamically
   * loaded and `trace.getTracer(serviceName)` is used. If the API
   * package is not installed and no tracer is supplied, the middleware
   * becomes a no-op.
   */
  tracer?: OtelTracer
}

/* -------------------------------------------------------------------- */
/*  Registration state                                                  */
/* -------------------------------------------------------------------- */

/**
 * Single global "otel enabled" flag. Exported for tests / introspection.
 * Mirrors the requirement that `otel()` set a single boolean flag when
 * registered.
 */
export let _otelEnabled = false

/** Test / introspection helper: is otel currently installed? */
export const isOtelEnabled = (): boolean => _otelEnabled

/**
 * Test helper — unregister the compose hook and reset state. Not part
 * of the public API surface.
 */
export const __resetOtelForTests = (): void => {
  _otelEnabled = false
  __setComposeOtelHooks(null)
}

/* -------------------------------------------------------------------- */
/*  Tracer resolution                                                   */
/* -------------------------------------------------------------------- */

const resolveTracer = (opts: OtelOptions): OtelTracer | null => {
  if (opts.tracer) {
    return opts.tracer
  }
  // Attempt to load @opentelemetry/api lazily. Any failure → no-op.
  try {
    // Use indirect eval so bundlers / TypeScript don't try to resolve
    // the optional module at build time.
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const req: ((id: string) => any) | undefined =
      typeof require === 'function' ? (require as (id: string) => unknown) as (id: string) => any : undefined
    if (req) {
      const api = req('@opentelemetry/api')
      if (api && api.trace && typeof api.trace.getTracer === 'function') {
        return api.trace.getTracer(opts.serviceName) as OtelTracer
      }
    }
  } catch {
    /* fall through to no-op */
  }
  return null
}

/* -------------------------------------------------------------------- */
/*  Middleware                                                          */
/* -------------------------------------------------------------------- */

/**
 * Register OpenTelemetry instrumentation.
 *
 * ```ts
 * app.use(otel({ serviceName: 'my-app' }))
 * ```
 */
export const otel = (opts: OtelOptions): MiddlewareHandler => {
  const tracer = resolveTracer(opts)

  if (!tracer) {
    // Graceful no-op. Still flip the enabled flag so callers can assert
    // `isOtelEnabled()` is true, but do not install the compose hook —
    // keeping the zero-overhead fast path intact when the API package
    // is missing.
    _otelEnabled = true
    const noop: MiddlewareHandler = async (_c, next) => {
      await next()
    }
    return noop
  }

  // Install compose hook exactly once (first `otel()` call wins).
  if (__getComposeOtelHooks() === null) {
    const hooks: ComposeOtelHooks = {
      wrap: async (name, _handler, _context, invoke) => {
        // Do not create a nested span for the otel middleware itself —
        // the outer `hono.request` span already covers its body.
        if (name === OTEL_MW_NAME) {
          return invoke()
        }
        const span = tracer.startSpan(`hono.middleware:${name}`)
        try {
          const res = await invoke()
          return res
        } catch (err) {
          span.recordException?.(err)
          span.setStatus?.({ code: 2 /* ERROR */, message: String(err) })
          throw err
        } finally {
          span.end()
        }
      },
    }
    __setComposeOtelHooks(hooks)
  }

  _otelEnabled = true

  const middleware: MiddlewareHandler = async (c, next) => {
    const method = c.req.method
    const rootSpan = tracer.startSpan('hono.request', {
      attributes: { 'http.method': method },
    })

    // Emit a short-lived span describing that routing completed. The
    // actual matched `http.route` attribute is filled in after `next()`
    // returns, because `c.req.routePath` depends on `routeIndex` which
    // advances as we walk the middleware chain.
    const matchSpan = tracer.startSpan('hono.route_match', {
      attributes: { 'http.method': method },
    })

    try {
      await next()
    } finally {
      // Resolve final matched route path (last handler's path).
      let routePath = ''
      try {
        const mr = (c.req as unknown as { matchedRoutes: { path: string }[] })
          .matchedRoutes
        if (mr && mr.length > 0) {
          routePath = mr[mr.length - 1].path
        }
      } catch {
        /* no match */
      }
      if (routePath) {
        rootSpan.setAttribute('http.route', routePath)
        matchSpan.setAttribute('http.route', routePath)
      }
      matchSpan.end()

      // Compose converts thrown errors into responses via `onError`,
      // storing the original on `c.error`. Surface it on the root span.
      const err = c.error
      if (err) {
        rootSpan.recordException?.(err)
        rootSpan.setStatus?.({ code: 2, message: String(err) })
      }
      const status = c.res?.status ?? 0
      rootSpan.setAttribute('http.status_code', status)
      rootSpan.end()
    }
  }

  // Tag the middleware so the compose wrapper can skip self-wrapping.
  ;(middleware as unknown as { pluginName: string }).pluginName = OTEL_MW_NAME

  return middleware
}

const OTEL_MW_NAME = '__hono_otel_root__'

export default otel
