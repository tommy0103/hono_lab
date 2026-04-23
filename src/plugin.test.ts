import { Hono } from './hono'
import {
  definePlugin,
  findDependencyCycle,
  getPluginDependsOn,
  getPluginName,
  isPlugin,
  topoSortPlugins,
} from './plugin'

describe('definePlugin', () => {
  it('attaches name + dependsOn metadata to the returned handler', () => {
    const p = definePlugin({
      name: 'auth',
      dependsOn: ['cors'],
      handler: async (_c, next) => {
        await next()
      },
    })
    expect(isPlugin(p)).toBe(true)
    expect(getPluginName(p)).toBe('auth')
    expect(getPluginDependsOn(p)).toEqual(['cors'])
  })

  it('defaults dependsOn to []', () => {
    const p = definePlugin({ name: 'x', handler: async (_c, next) => next() })
    expect(getPluginDependsOn(p)).toEqual([])
  })

  it('throws on invalid options', () => {
    expect(() => definePlugin({ name: '', handler: async () => {} } as any)).toThrow(/name/)
    expect(() =>
      definePlugin({ name: 'a', handler: 42 as any } as any)
    ).toThrow(/handler.*function/)
    expect(() =>
      definePlugin({ name: 'a', dependsOn: ['', 'b'] as any, handler: async () => {} })
    ).toThrow(/dependsOn/)
  })

  it('does not pollute Function.name (which would conflict)', () => {
    const p = definePlugin({
      name: 'auth',
      handler: async (_c, next) => next(),
    })
    // Function.prototype.name is unchanged (we use a custom symbol-like key).
    expect(p.name).not.toBe('auth')
  })
})

describe('topoSortPlugins', () => {
  type P = { name: string; dependsOn: readonly string[]; payload: number }
  const p = (name: string, deps: string[] = [], payload = 0): P => ({
    name,
    dependsOn: deps,
    payload,
  })

  it('returns a stable copy when there are no dependencies', () => {
    const list = [p('a'), p('b'), p('c')]
    expect(topoSortPlugins(list).map((x) => x.name)).toEqual(['a', 'b', 'c'])
  })

  it('orders dependencies before dependents', () => {
    const list = [p('auth', ['cors']), p('cors')]
    expect(topoSortPlugins(list).map((x) => x.name)).toEqual(['cors', 'auth'])
  })

  it('handles diamond dependencies', () => {
    const list = [p('d', ['b', 'c']), p('a'), p('b', ['a']), p('c', ['a'])]
    const order = topoSortPlugins(list).map((x) => x.name)
    expect(order.indexOf('a')).toBeLessThan(order.indexOf('b'))
    expect(order.indexOf('a')).toBeLessThan(order.indexOf('c'))
    expect(order.indexOf('b')).toBeLessThan(order.indexOf('d'))
    expect(order.indexOf('c')).toBeLessThan(order.indexOf('d'))
  })

  it('throws PluginDependencyError when a dependency is missing', () => {
    expect(() => topoSortPlugins([p('auth', ['cors'])])).toThrow(
      /Plugin "auth" declares dependency on "cors"/
    )
    try {
      topoSortPlugins([p('auth', ['cors'])])
    } catch (e: any) {
      expect(e.name).toBe('PluginDependencyError')
    }
  })
})

describe('findDependencyCycle', () => {
  it('returns null on an acyclic graph', () => {
    const g = new Map<string, readonly string[]>([
      ['a', []],
      ['b', ['a']],
      ['c', ['a', 'b']],
    ])
    expect(findDependencyCycle(g)).toBeNull()
  })

  it('detects a 2-node cycle', () => {
    const g = new Map<string, readonly string[]>([
      ['a', ['b']],
      ['b', ['a']],
    ])
    const cycle = findDependencyCycle(g)
    expect(cycle).not.toBeNull()
    expect(cycle![0]).toBe(cycle![cycle!.length - 1])
    // The cycle should mention both nodes.
    expect(new Set(cycle!)).toEqual(new Set(['a', 'b']))
  })

  it('detects a 3-node cycle', () => {
    const g = new Map<string, readonly string[]>([
      ['a', ['b']],
      ['b', ['c']],
      ['c', ['a']],
    ])
    const cycle = findDependencyCycle(g)
    expect(cycle).not.toBeNull()
    expect(new Set(cycle!)).toEqual(new Set(['a', 'b', 'c']))
  })

  it('ignores edges to non-graph nodes (missing deps)', () => {
    const g = new Map<string, readonly string[]>([
      ['a', ['ghost']],
      ['b', ['a']],
    ])
    expect(findDependencyCycle(g)).toBeNull()
  })
})

describe('Hono integration: plugin middleware', () => {
  it('runs declared dependencies before dependents at request time', async () => {
    const order: string[] = []
    const cors = definePlugin({
      name: 'cors',
      handler: async (_c, next) => {
        order.push('cors:before')
        await next()
        order.push('cors:after')
      },
    })
    const auth = definePlugin({
      name: 'auth',
      dependsOn: ['cors'],
      handler: async (_c, next) => {
        order.push('auth:before')
        await next()
        order.push('auth:after')
      },
    })

    const app = new Hono()
    // Register in REVERSE dependency order to verify topo sort happens.
    app.use('*', auth)
    app.use('*', cors)
    app.get('/', (c) => {
      order.push('handler')
      return c.text('ok')
    })

    const res = await app.request('/')
    expect(res.status).toBe(200)
    expect(await res.text()).toBe('ok')
    expect(order).toEqual([
      'cors:before',
      'auth:before',
      'handler',
      'auth:after',
      'cors:after',
    ])
  })

  it('preserves backward compatibility for plain middleware', async () => {
    const order: string[] = []
    const app = new Hono()
    app.use('*', async (_c, next) => {
      order.push('a')
      await next()
      order.push('a-end')
    })
    app.use('*', async (_c, next) => {
      order.push('b')
      await next()
      order.push('b-end')
    })
    app.get('/', (c) => {
      order.push('h')
      return c.text('ok')
    })
    const res = await app.request('/')
    expect(res.status).toBe(200)
    expect(order).toEqual(['a', 'b', 'h', 'b-end', 'a-end'])
  })

  it('does not move plugins past plain-middleware barriers', async () => {
    const order: string[] = []
    const cors = definePlugin({
      name: 'cors',
      handler: async (_c, next) => {
        order.push('cors')
        await next()
      },
    })
    const auth = definePlugin({
      name: 'auth',
      dependsOn: ['cors'],
      handler: async (_c, next) => {
        order.push('auth')
        await next()
      },
    })

    const app = new Hono()
    app.use('*', auth) // plugin (run #1)
    app.use('*', async (_c, next) => {
      order.push('plain')
      await next()
    }) // barrier
    app.use('*', cors) // plugin (run #2)
    app.get('/', (c) => {
      order.push('h')
      return c.text('ok')
    })

    // Because the plain middleware acts as a barrier, `auth` is in run #1
    // alone — its missing dep "cors" should trigger a PluginDependencyError
    // at dispatch time.
    const res = await app.request('/')
    // The framework's error handler converts thrown errors to 500.
    expect(res.status).toBe(500)
  })

  it('detects cycles at registration time with a clear error', () => {
    const a = definePlugin({
      name: 'a',
      dependsOn: ['b'],
      handler: async (_c, next) => next(),
    })
    const b = definePlugin({
      name: 'b',
      dependsOn: ['a'],
      handler: async (_c, next) => next(),
    })
    const app = new Hono()
    app.use('*', a)
    expect(() => app.use('*', b)).toThrow(/Plugin dependency cycle detected/)
    try {
      const app2 = new Hono()
      app2.use('*', a)
      app2.use('*', b)
    } catch (e: any) {
      expect(e.name).toBe('PluginDependencyError')
      // Cycle message lists involved nodes.
      expect(e.message).toMatch(/a/)
      expect(e.message).toMatch(/b/)
    }
  })

  it('detects 3-node cycles at registration time', () => {
    const a = definePlugin({ name: 'a', dependsOn: ['b'], handler: async (_c, n) => n() })
    const b = definePlugin({ name: 'b', dependsOn: ['c'], handler: async (_c, n) => n() })
    const c = definePlugin({ name: 'c', dependsOn: ['a'], handler: async (_c, n) => n() })
    const app = new Hono()
    app.use('*', a)
    app.use('*', b)
    expect(() => app.use('*', c)).toThrow(/Plugin dependency cycle detected/)
  })

  it('reports missing-dependency errors when the dep is never registered', async () => {
    const auth = definePlugin({
      name: 'auth',
      dependsOn: ['cors'],
      handler: async (_c, next) => next(),
    })
    const app = new Hono()
    app.onError((err, c) => c.text(err.message, 500))
    app.use('*', auth)
    app.get('/', (c) => c.text('ok'))
    const res = await app.request('/')
    expect(res.status).toBe(500)
    const body = await res.text()
    expect(body).toMatch(/Plugin "auth" declares dependency on "cors"/)
  })

  it('mixes plain middleware + plugins correctly', async () => {
    const order: string[] = []
    const cors = definePlugin({
      name: 'cors',
      handler: async (_c, next) => {
        order.push('cors')
        await next()
      },
    })
    const auth = definePlugin({
      name: 'auth',
      dependsOn: ['cors'],
      handler: async (_c, next) => {
        order.push('auth')
        await next()
      },
    })

    const app = new Hono()
    // All plugins together → one run, sorted.
    app.use('*', auth)
    app.use('*', cors)
    // Plain middleware AFTER all plugins is fine — it runs after the sorted run.
    app.use('*', async (_c, next) => {
      order.push('logger')
      await next()
    })
    app.get('/', (c) => {
      order.push('h')
      return c.text('ok')
    })
    const res = await app.request('/')
    expect(res.status).toBe(200)
    expect(order).toEqual(['cors', 'auth', 'logger', 'h'])
  })
})
