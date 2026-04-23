/**
 * Compile-time type tests for the plugin / dependency-aware Context system.
 *
 * These tests are *not* run by vitest at runtime — they exist purely to be
 * type-checked by `tsc --noEmit -p tsconfig.spec.json`. A failure shows up as
 * a TypeScript error at build time.
 *
 * We use `expectTypeOf` from vitest, whose assertion methods enforce type
 * equality / assignability at compile time.
 */

import { expectTypeOf } from 'vitest'
import type { Context } from './context'
import { definePlugin } from './plugin'
import type {
  Env,
  HonoPluginRegistry,
  MergeProvides,
  PluginEnv,
  ProvidesOf,
} from './types'

// ---------------------------------------------------------------------------
// Augment the registry with two test plugins. This block is compile-time only.
// ---------------------------------------------------------------------------

interface TestUser {
  id: string
  name: string
}
interface TestRequestId {
  requestId: string
}

declare module './types' {
  interface HonoPluginRegistry {
    'test:auth': { user: TestUser }
    'test:requestId': TestRequestId
  }
}

// ---------------------------------------------------------------------------
// ProvidesOf
// ---------------------------------------------------------------------------

// Known plugin names resolve to their provides map.
expectTypeOf<ProvidesOf<'test:auth'>>().toEqualTypeOf<{ user: TestUser }>()
expectTypeOf<ProvidesOf<'test:requestId'>>().toEqualTypeOf<TestRequestId>()

// Unknown plugin names resolve to `{}` (graceful fallback).
expectTypeOf<ProvidesOf<'not-registered'>>().toEqualTypeOf<{}>()

// ---------------------------------------------------------------------------
// MergeProvides
// ---------------------------------------------------------------------------

// Empty deps tuple → `{}`.
expectTypeOf<MergeProvides<readonly []>>().toEqualTypeOf<{}>()

// Single-dep tuple resolves to that plugin's provides.
expectTypeOf<MergeProvides<readonly ['test:auth']>>().toMatchTypeOf<{ user: TestUser }>()

// Multi-dep tuple intersects all provides.
type Multi = MergeProvides<readonly ['test:auth', 'test:requestId']>
expectTypeOf<Multi>().toMatchTypeOf<{ user: TestUser; requestId: string }>()

// ---------------------------------------------------------------------------
// PluginEnv
// ---------------------------------------------------------------------------

type AuthEnv = PluginEnv<readonly ['test:auth'], {}, Env>
expectTypeOf<AuthEnv['Variables']>().toMatchTypeOf<{ user: TestUser }>()

type CombinedEnv = PluginEnv<readonly ['test:auth', 'test:requestId'], { extra: number }, Env>
expectTypeOf<CombinedEnv['Variables']>().toMatchTypeOf<{
  user: TestUser
  requestId: string
  extra: number
}>()

// ---------------------------------------------------------------------------
// definePlugin: handler context inference
// ---------------------------------------------------------------------------

// (1) A plugin with no deps and no provides — handler `c` is just a Context.
const plain = definePlugin({
  name: 'test:plain',
  handler: async (c, next) => {
    expectTypeOf(c).toMatchTypeOf<Context>()
    await next()
  },
})
expectTypeOf(plain).toBeFunction()

// (2) A plugin declaring its own `provides` — `c.set` accepts that key with
// the right value type, and `c.get` returns the right type.
const auth = definePlugin<{ user: TestUser }>({
  name: 'test:auth-impl',
  // provides is purely a type carrier; no runtime cost.
  handler: async (c, next) => {
    // c.set is typed: the key 'user' is allowed and value must be TestUser.
    c.set('user', { id: '1', name: 'a' })
    const u = c.get('user')
    expectTypeOf(u).toEqualTypeOf<TestUser>()
    await next()
  },
})
expectTypeOf(auth).toBeFunction()

// (3) A downstream plugin that depends on a registered plugin — handler `c`
// auto-infers `Variables` from the registry without any manual generics.
const protectedRoute = definePlugin({
  name: 'test:protected',
  dependsOn: ['test:auth'] as const,
  handler: async (c, next) => {
    const user = c.get('user')
    // Crucial assertion: `user` is typed as TestUser, not unknown / any.
    expectTypeOf(user).toEqualTypeOf<TestUser>()
    await next()
  },
})
expectTypeOf(protectedRoute).toBeFunction()

// (4) A plugin depending on multiple plugins — both deps' provides are merged.
const both = definePlugin({
  name: 'test:both',
  dependsOn: ['test:auth', 'test:requestId'] as const,
  handler: async (c, next) => {
    expectTypeOf(c.get('user')).toEqualTypeOf<TestUser>()
    expectTypeOf(c.get('requestId')).toEqualTypeOf<string>()
    await next()
  },
})
expectTypeOf(both).toBeFunction()

// (5) A plugin combining own `provides` + deps — both visible inside handler.
const combined = definePlugin<{ traceId: string }, readonly ['test:auth']>({
  name: 'test:combined',
  dependsOn: ['test:auth'] as const,
  handler: async (c, next) => {
    c.set('traceId', 'abc')
    expectTypeOf(c.get('traceId')).toEqualTypeOf<string>()
    expectTypeOf(c.get('user')).toEqualTypeOf<TestUser>()
    await next()
  },
})
expectTypeOf(combined).toBeFunction()

// (6) Depending on an UN-registered plugin name still type-checks (no
// auto-completion, but no compile error either — graceful degradation).
const unknownDep = definePlugin({
  name: 'test:downstream-of-unknown',
  dependsOn: ['not-registered'] as const,
  handler: async (_c, next) => {
    await next()
  },
})
expectTypeOf(unknownDep).toBeFunction()

// ---------------------------------------------------------------------------
// HonoPluginRegistry is module-augmentable (compile-time only).
// ---------------------------------------------------------------------------
// 'test:auth' and 'test:requestId' must be assignable to keyof HonoPluginRegistry.
type _RegistryKeys = keyof HonoPluginRegistry
type _Verify1 = 'test:auth' extends _RegistryKeys ? true : false
type _Verify2 = 'test:requestId' extends _RegistryKeys ? true : false
const _v1 = true as _Verify1
const _v2 = true as _Verify2
void _v1
void _v2
