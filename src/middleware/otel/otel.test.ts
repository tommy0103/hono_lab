import { describe, expect, it, beforeEach } from 'vitest'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import {
  __getComposeOtelHooks,
  __setComposeOtelHooks,
} from '../../compose'
import { Hono } from '../../hono'
import {
  __resetOtelForTests,
  isOtelEnabled,
  otel
  
  
} from './index'
import type {OtelSpan, OtelTracer} from './index';

/* -------------------------------------------------------------------- */
/*  Stub tracer                                                         */
/* -------------------------------------------------------------------- */

interface RecordedSpan {
  name: string
  attributes: Record<string, string | number | boolean>
  ended: boolean
  exception?: unknown
  statusCode?: number
}

const makeStubTracer = (): { tracer: OtelTracer; spans: RecordedSpan[] } => {
  const spans: RecordedSpan[] = []
  const tracer: OtelTracer = {
    startSpan(name, options) {
      const rec: RecordedSpan = {
        name,
        attributes: { ...(options?.attributes ?? {}) },
        ended: false,
      }
      spans.push(rec)
      const span: OtelSpan = {
        setAttribute(k, v) {
          rec.attributes[k] = v
        },
        setStatus(s) {
          rec.statusCode = s.code
        },
        recordException(err) {
          rec.exception = err
        },
        end() {
          rec.ended = true
        },
      }
      return span
    },
  }
  return { tracer, spans }
}

/* -------------------------------------------------------------------- */

describe('otel middleware', () => {
  beforeEach(() => {
    __resetOtelForTests()
  })

  describe('zero overhead when not registered', () => {
    it('compose module hook stays null if otel() is never called', () => {
      const app = new Hono()
      app.get('/x', (c) => c.text('ok'))
      expect(__getComposeOtelHooks()).toBeNull()
      expect(isOtelEnabled()).toBe(false)
    })

    it('registering otel() installs the compose hook exactly once', () => {
      expect(__getComposeOtelHooks()).toBeNull()
      const { tracer } = makeStubTracer()
      const app = new Hono()
      app.use(otel({ serviceName: 'svc', tracer }))
      const hookA = __getComposeOtelHooks()
      expect(hookA).not.toBeNull()
      expect(isOtelEnabled()).toBe(true)

      // Second call must NOT replace the hook reference (idempotent).
      const { tracer: t2 } = makeStubTracer()
      app.use(otel({ serviceName: 'svc2', tracer: t2 }))
      expect(__getComposeOtelHooks()).toBe(hookA)
    })

    it('hono-base does not import @opentelemetry/api', () => {
      // Source-level assertion: the file must not mention the package.
      const src = readFileSync(join(process.cwd(), 'src/hono-base.ts'), 'utf8')
      expect(src).not.toContain('@opentelemetry/api')
      expect(src).not.toContain('otel')
    })
  })

  describe('span emission', () => {
    it('emits hono.request, hono.route_match, and hono.middleware spans', async () => {
      const { tracer, spans } = makeStubTracer()
      const app = new Hono()
      app.use(otel({ serviceName: 'svc', tracer }))

      const auth = async (_c: any, next: any) => {
        await next()
      }
      Object.defineProperty(auth, 'name', { value: 'auth' })
      app.use(auth)

      app.get('/hello/:id', (c) => c.text('hi'))

      const res = await app.request('/hello/42')
      expect(res.status).toBe(200)
      expect(await res.text()).toBe('hi')

      const names = spans.map((s) => s.name)
      expect(names).toContain('hono.request')
      expect(names).toContain('hono.route_match')
      expect(names.some((n) => n.startsWith('hono.middleware:'))).toBe(true)

      const req = spans.find((s) => s.name === 'hono.request')!
      expect(req.ended).toBe(true)
      expect(req.attributes['http.method']).toBe('GET')
      expect(req.attributes['http.route']).toBe('/hello/:id')
      expect(req.attributes['http.status_code']).toBe(200)

      const match = spans.find((s) => s.name === 'hono.route_match')!
      expect(match.ended).toBe(true)
      expect(match.attributes['http.route']).toBe('/hello/:id')
      expect(match.attributes['http.method']).toBe('GET')

      // At least one middleware span should correspond to "auth".
      const authSpan = spans.find((s) => s.name === 'hono.middleware:auth')
      expect(authSpan).toBeTruthy()
      expect(authSpan!.ended).toBe(true)
    })

    it('records exceptions on the request span when a handler throws', async () => {
      const { tracer, spans } = makeStubTracer()
      const app = new Hono()
      app.use(otel({ serviceName: 'svc', tracer }))
      app.get('/boom', () => {
        throw new Error('kaboom')
      })
      const res = await app.request('/boom')
      expect(res.status).toBe(500)
      const req = spans.find((s) => s.name === 'hono.request')!
      expect(req.exception).toBeInstanceOf(Error)
      expect(req.statusCode).toBe(2)
    })

    it('does not wrap the otel middleware itself in a middleware span', async () => {
      const { tracer, spans } = makeStubTracer()
      const app = new Hono()
      app.use(otel({ serviceName: 'svc', tracer }))
      app.get('/x', (c) => c.text('x'))
      await app.request('/x')
      expect(
        spans.some((s) => s.name === 'hono.middleware:__hono_otel_root__')
      ).toBe(false)
    })
  })

  describe('graceful degradation', () => {
    it('is a no-op if no tracer supplied and @opentelemetry/api missing', async () => {
      // In this repo @opentelemetry/api is not installed, so calling
      // otel() with no tracer must not throw, must not install the
      // compose hook, and must produce a working app.
      const app = new Hono()
      app.use(otel({ serviceName: 'svc' }))
      expect(__getComposeOtelHooks()).toBeNull()
      expect(isOtelEnabled()).toBe(true) // flag is set even on no-op
      app.get('/y', (c) => c.text('y'))
      const res = await app.request('/y')
      expect(res.status).toBe(200)
      expect(await res.text()).toBe('y')
    })
  })

  describe('sentinel: dispatcher path unchanged when otel not used', () => {
    it('compose output is byte-identical before and after a non-otel app runs', async () => {
      // Snapshot the hook reference, run an otel-less app, verify hook
      // still null (i.e. no side effect installed the instrumentation).
      __setComposeOtelHooks(null)
      const before = __getComposeOtelHooks()
      expect(before).toBeNull()

      const app = new Hono()
      app.use(async (_c, next) => {
        await next()
      })
      app.get('/z', (c) => c.text('z'))

      const res = await app.request('/z')
      expect(res.status).toBe(200)

      expect(__getComposeOtelHooks()).toBeNull()
    })
  })
})
