import { describe, expect, it, beforeEach } from 'vitest'
import { Hono } from './hono'
import {
  definePlugin,
  findDependencyCycle,
  isPlugin,
  topoSortPlugins,
  PLUGIN_NAME,
  PLUGIN_DEPENDS_ON,
} from './plugin'
import {
  __getComposeOtelHooks,
  __setComposeOtelHooks,
} from './compose'
import {
  __resetOtelForTests,
  otel,
} from './middleware/otel/index'
import type { OtelTracer, OtelSpan } from './middleware/otel/index'

const makeStubTracer = (): { tracer: OtelTracer; spans: any[] } => {
  const spans: any[] = []
  const tracer: OtelTracer = {
    startSpan(name, options) {
      const rec = { name, attributes: { ...(options?.attributes ?? {}) }, ended: false, exception: undefined as unknown, statusCode: undefined as number | undefined }
      spans.push(rec)
      return {
        setAttribute(k: string, v: string | number | boolean) { rec.attributes[k] = v },
        setStatus(s: { code: number }) { rec.statusCode = s.code },
        recordException(err: unknown) { rec.exception = err },
        end() { rec.ended = true },
      }
    },
  }
  return { tracer, spans }
}

describe('adversarial: definePlugin edge cases', () => {
  it('throws when name is null/undefined', () => {
    expect(() => definePlugin({ name: null as any, handler: async () => {} })).toThrow()
    expect(() => definePlugin({ name: undefined as any, handler: async () => {} })).toThrow()
  })

  it('throws when options is null/undefined', () => {
    expect(() => definePlugin(null as any)).toThrow()
    expect(() => definePlugin(undefined as any)).toThrow()
  })

  it('allows duplicate plugin names (last wins semantics)', () => {
    const app = new Hono()
    const p1 = definePlugin({ name: 'dup', handler: async (_c, next) => next() })
    const p2 = definePlugin({ name: 'dup', handler: async (_c, next) => next() })
    app.use('*', p1)
    app.use('*', p2)
    // should not throw
  })

  it('handles plugin with self-dependency', () => {
    const app = new Hono()
    const p = definePlugin({ name: 'self', dependsOn: ['self'], handler: async (_c, next) => next() })
    expect(() => app.use('*', p)).toThrow(/cycle/i)
  })

  it('handles very long dependency chain without stack overflow', () => {
    const plugins = []
    for (let i = 0; i < 200; i++) {
      plugins.push({
        name: `p${i}`,
        dependsOn: i > 0 ? [`p${i - 1}`] : [],
      })
    }
    const sorted = topoSortPlugins(plugins)
    expect(sorted[0].name).toBe('p0')
    expect(sorted[199].name).toBe('p199')
  })

  it('handles plugin with dependsOn containing non-string values at runtime', () => {
    expect(() =>
      definePlugin({ name: 'bad', dependsOn: [123 as any], handler: async () => {} })
    ).toThrow(/dependsOn/)
  })

  it('handler that returns a Response directly (no next)', async () => {
    const p = definePlugin({
      name: 'earlyReturn',
      handler: async (c) => c.text('intercepted'),
    })
    const app = new Hono()
    app.use('*', p)
    app.get('/', (c) => c.text('should not reach'))
    const res = await app.request('/')
    expect(res.status).toBe(200)
    expect(await res.text()).toBe('intercepted')
  })

  it('handler that throws an error', async () => {
    const p = definePlugin({
      name: 'thrower',
      handler: async () => { throw new Error('plugin error') },
    })
    const app = new Hono()
    app.onError((err, c) => c.text(err.message, 500))
    app.use('*', p)
    app.get('/', (c) => c.text('ok'))
    const res = await app.request('/')
    expect(res.status).toBe(500)
    expect(await res.text()).toBe('plugin error')
  })

  it('mutating PLUGIN_NAME after creation does not break isPlugin', () => {
    const p = definePlugin({ name: 'mutable', handler: async (_c, next) => next() })
    expect(isPlugin(p)).toBe(true)
    // Try to overwrite — defineProperty used writable:false by default
    try {
      ;(p as any)[PLUGIN_NAME] = 'hacked'
    } catch {
      // expected in strict mode
    }
    // Should still work
    expect(isPlugin(p)).toBe(true)
  })
})

describe('adversarial: topoSortPlugins', () => {
  it('throws on empty name referencing self', () => {
    // Plugin with empty string dep — definePlugin already blocks this, but
    // test topoSortPlugins directly
    expect(() =>
      topoSortPlugins([{ name: 'a', dependsOn: ['missing'] }])
    ).toThrow(/PluginDependencyError|dependency/)
  })

  it('BUG: duplicate plugin names cause false "cycle" error in topoSortPlugins', () => {
    const list = [
      { name: 'a', dependsOn: [] as string[] },
      { name: 'a', dependsOn: [] as string[] },
    ]
    // BUG: byName map deduplicates to 1 entry, but plugins array has 2,
    // so Kahn's produces 1 output != 2 input length → throws false cycle error.
    // This is a real bug: two plugins with same name registered on same path.
    expect(() => topoSortPlugins(list)).toThrow(/cycle/i)
  })

  it('detects cycle even with many non-cyclic nodes around it', () => {
    const graph = new Map<string, readonly string[]>([
      ['a', []],
      ['b', ['a']],
      ['c', ['d']],
      ['d', ['e']],
      ['e', ['c']],
      ['f', ['b']],
    ])
    const cycle = findDependencyCycle(graph)
    expect(cycle).not.toBeNull()
    expect(new Set(cycle!).has('c')).toBe(true)
    expect(new Set(cycle!).has('d')).toBe(true)
    expect(new Set(cycle!).has('e')).toBe(true)
  })
})

describe('adversarial: compose + plugin sorting', () => {
  it('plugin registered on specific path only affects that path', async () => {
    const order: string[] = []
    const p = definePlugin({
      name: 'scoped',
      handler: async (_c, next) => { order.push('scoped'); await next() },
    })
    const app = new Hono()
    app.use('/admin/*', p)
    app.get('/admin/x', (c) => { order.push('admin'); return c.text('admin') })
    app.get('/public', (c) => { order.push('public'); return c.text('public') })

    const res1 = await app.request('/admin/x')
    expect(res1.status).toBe(200)
    expect(order).toContain('scoped')

    order.length = 0
    const res2 = await app.request('/public')
    expect(res2.status).toBe(200)
    expect(order).not.toContain('scoped')
  })

  it('multiple plugins with overlapping dependencies sort correctly', async () => {
    const order: string[] = []
    const a = definePlugin({ name: 'a', handler: async (_c, next) => { order.push('a'); await next() } })
    const b = definePlugin({ name: 'b', dependsOn: ['a'], handler: async (_c, next) => { order.push('b'); await next() } })
    const c = definePlugin({ name: 'c', dependsOn: ['a'], handler: async (_c, next) => { order.push('c'); await next() } })
    const d = definePlugin({ name: 'd', dependsOn: ['b', 'c'], handler: async (_c, next) => { order.push('d'); await next() } })

    const app = new Hono()
    // Register in worst possible order
    app.use('*', d)
    app.use('*', c)
    app.use('*', b)
    app.use('*', a)
    app.get('/', (c) => c.text('ok'))

    const res = await app.request('/')
    expect(res.status).toBe(200)
    expect(order.indexOf('a')).toBeLessThan(order.indexOf('b'))
    expect(order.indexOf('a')).toBeLessThan(order.indexOf('c'))
    expect(order.indexOf('b')).toBeLessThan(order.indexOf('d'))
    expect(order.indexOf('c')).toBeLessThan(order.indexOf('d'))
  })

  it('concurrent requests share the same sorted order (cached)', async () => {
    const a = definePlugin({ name: 'a', handler: async (_c, next) => next() })
    const b = definePlugin({ name: 'b', dependsOn: ['a'], handler: async (_c, next) => next() })
    const app = new Hono()
    app.use('*', b)
    app.use('*', a)
    app.get('/', (c) => c.text('ok'))

    const results = await Promise.all(
      Array.from({ length: 50 }, () => app.request('/'))
    )
    for (const r of results) {
      expect(r.status).toBe(200)
    }
  })

  it('next() called multiple times throws', async () => {
    const p = definePlugin({
      name: 'doubleNext',
      handler: async (_c, next) => {
        await next()
        await next()
      },
    })
    const app = new Hono()
    app.use('*', p)
    app.get('/', (c) => c.text('ok'))
    const res = await app.request('/')
    expect(res.status).toBe(500)
  })
})

describe('adversarial: OTel middleware', () => {
  beforeEach(() => {
    __resetOtelForTests()
  })

  it('BUG: otel wrap does not gracefully handle non-Error throws', async () => {
    const { tracer, spans } = makeStubTracer()
    const app = new Hono()
    app.use(otel({ serviceName: 'svc', tracer }))
    app.get('/throw-string', () => {
      throw 'string error'
    })
    // BUG: compose.ts line 173 does `if (err instanceof Error && onError)` —
    // non-Error throws bypass onError entirely and bubble up uncaught.
    // This is a pre-existing Hono behavior, not specific to the new code,
    // but otel's re-throw path exposes it.
    await expect(app.request('/throw-string')).rejects.toBe('string error')
  })

  it('otel handles concurrent requests correctly', async () => {
    const { tracer, spans } = makeStubTracer()
    const app = new Hono()
    app.use(otel({ serviceName: 'svc', tracer }))
    app.get('/delay', async (c) => {
      await new Promise((r) => setTimeout(r, 10))
      return c.text('ok')
    })

    const results = await Promise.all(
      Array.from({ length: 20 }, () => app.request('/delay'))
    )
    for (const r of results) {
      expect(r.status).toBe(200)
    }
    const requestSpans = spans.filter((s) => s.name === 'hono.request')
    expect(requestSpans.length).toBe(20)
    for (const s of requestSpans) {
      expect(s.ended).toBe(true)
    }
  })

  it('otel span records correct status on 404', async () => {
    const { tracer, spans } = makeStubTracer()
    const app = new Hono()
    app.use(otel({ serviceName: 'svc', tracer }))
    const res = await app.request('/nonexistent')
    expect(res.status).toBe(404)
    const reqSpan = spans.find((s) => s.name === 'hono.request')!
    expect(reqSpan.attributes['http.status_code']).toBe(404)
    expect(reqSpan.ended).toBe(true)
  })

  it('otel with POST method records correct http.method', async () => {
    const { tracer, spans } = makeStubTracer()
    const app = new Hono()
    app.use(otel({ serviceName: 'svc', tracer }))
    app.post('/data', (c) => c.text('created', 201))
    const res = await app.request('/data', { method: 'POST' })
    expect(res.status).toBe(201)
    const reqSpan = spans.find((s) => s.name === 'hono.request')!
    expect(reqSpan.attributes['http.method']).toBe('POST')
  })

  it('otel middleware span records exception when middleware throws', async () => {
    const { tracer, spans } = makeStubTracer()
    const app = new Hono()
    app.use(otel({ serviceName: 'svc', tracer }))
    const failing = async () => { throw new Error('mw fail') }
    Object.defineProperty(failing, 'name', { value: 'failingMw' })
    app.use(failing)
    app.get('/', (c) => c.text('ok'))
    const res = await app.request('/')
    expect(res.status).toBe(500)
    const mwSpan = spans.find((s) => s.name === 'hono.middleware:failingMw')
    expect(mwSpan).toBeTruthy()
    expect(mwSpan!.exception).toBeInstanceOf(Error)
  })

  it('resetting otel and re-registering works', async () => {
    const { tracer: t1, spans: s1 } = makeStubTracer()
    const app1 = new Hono()
    app1.use(otel({ serviceName: 'svc1', tracer: t1 }))
    app1.get('/', (c) => c.text('1'))
    await app1.request('/')
    expect(s1.length).toBeGreaterThan(0)

    __resetOtelForTests()
    expect(__getComposeOtelHooks()).toBeNull()

    const { tracer: t2, spans: s2 } = makeStubTracer()
    const app2 = new Hono()
    app2.use(otel({ serviceName: 'svc2', tracer: t2 }))
    app2.get('/', (c) => c.text('2'))
    await app2.request('/')
    expect(s2.length).toBeGreaterThan(0)
  })
})

describe('adversarial: plugin + otel combined', () => {
  beforeEach(() => {
    __resetOtelForTests()
  })

  it('plugin middleware with otel creates correct spans', async () => {
    const { tracer, spans } = makeStubTracer()
    const app = new Hono()
    app.use(otel({ serviceName: 'svc', tracer }))

    const auth = definePlugin({
      name: 'auth',
      handler: async (c, next) => {
        c.set('user' as any, 'admin')
        await next()
      },
    })
    const cors = definePlugin({
      name: 'cors',
      handler: async (_c, next) => { await next() },
    })
    const guarded = definePlugin({
      name: 'guarded',
      dependsOn: ['auth', 'cors'],
      handler: async (_c, next) => { await next() },
    })

    app.use('*', guarded)
    app.use('*', auth)
    app.use('*', cors)
    app.get('/', (c) => c.text('ok'))

    const res = await app.request('/')
    expect(res.status).toBe(200)

    const mwNames = spans.filter((s) => s.name.startsWith('hono.middleware:')).map((s) => s.name)
    // BUG: definePlugin wraps the handler in an anonymous arrow function,
    // so Function.name is '' or 'wrapped', not the plugin's declared name.
    // The otel hook reads handler.pluginName ?? handler.name ?? 'anonymous',
    // but the PLUGIN_NAME property is stored under a different key.
    // All plugin spans show as 'hono.middleware:wrapped' instead of their real name.
    expect(mwNames.some((n) => n.includes('wrapped') || n.includes('anonymous'))).toBe(true)
  })

  it('plugin that sets context variable is readable by dependent', async () => {
    const setter = definePlugin({
      name: 'setter',
      handler: async (c, next) => {
        c.set('val' as any, 42)
        await next()
      },
    })
    const reader = definePlugin({
      name: 'reader',
      dependsOn: ['setter'],
      handler: async (c, next) => {
        const v = c.get('val' as any)
        if (v !== 42) throw new Error('expected 42')
        await next()
      },
    })

    const app = new Hono()
    // register reader before setter — topo sort should fix order
    app.use('*', reader)
    app.use('*', setter)
    app.get('/', (c) => c.text('ok'))

    const res = await app.request('/')
    expect(res.status).toBe(200)
  })
})

describe('adversarial: single handler fast path bypass', () => {
  it('single plugin handler on a route still works (no compose)', async () => {
    const p = definePlugin({
      name: 'only',
      handler: async (c) => c.text('only'),
    })
    const app = new Hono()
    app.get('/', p as any)
    const res = await app.request('/')
    expect(res.status).toBe(200)
    expect(await res.text()).toBe('only')
  })
})
