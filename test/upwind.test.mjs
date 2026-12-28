import assert from 'node:assert/strict'
import { execFile } from 'node:child_process'
import { mkdir, mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises'
import { createRequire } from 'node:module'
import { join } from 'node:path'
import test from 'node:test'
import { pathToFileURL } from 'node:url'
import { promisify } from 'node:util'
import upwind from '@stayingupwind/adapter'
import adapter, { withPhinbel } from 'phinbel/upwind'

const require = createRequire(import.meta.url)
const context = {
  phase: 'phase-production-build',
  projectDir: process.cwd(),
  nextVersion: '16.5.3',
}
const glob = '**/node_modules/fast-crc32c/loader.js'

test('Upwind keeps its own build output, capabilities and name', () => {
  assert.equal(adapter.name, upwind.name)
  assert.equal(adapter.onBuildComplete, upwind.onBuildComplete)
  assert.equal(adapter.getCapabilities, upwind.getCapabilities)
  assert.notEqual(adapter.modifyConfig, upwind.modifyConfig)
})

test('Turbopack checks the resolved package entry only on production server builds', async (t) => {
  t.mock.property(process, 'env', { ...process.env, TURBOPACK: '1' })
  const base = {
    name: 'host',
    async modifyConfig() {
      return { turbopack: { rules: { '*.svg': { loaders: ['svg-loader'] } } } }
    },
  }
  const config = await withPhinbel(base).modifyConfig({}, context)
  const rules = config.turbopack.rules
  assert.deepEqual(rules['*.svg'], { loaders: ['svg-loader'] })
  assert.deepEqual(rules[glob].condition, { all: ['production', { not: 'browser' }] })
  const [entry] = rules[glob].loaders
  const loader = require(entry.loader)
  const call = (resourcePath, opts = entry.options) =>
    loader.call({ resourcePath, getOptions: () => opts }, 'original')
  const resolved = require.resolve('fast-crc32c')
  assert.match(call(resolved), /require\("\.\/impls\/js_crc32c\.js"\)/)
  assert.equal(call(resolved, { phinbel: '{"exclude":["fast-crc32c"]}' }), 'original')
  assert.equal(call(resolved, { phinbel: '{"mode":"audit"}' }), 'original')
  assert.equal(call(require.resolve('fast-crc32c/impls/js_crc32c.js')), 'original')
})

test('Turbopack skips excluded subpaths before validating active overrides', async (t) => {
  t.mock.property(process, 'env', { ...process.env, TURBOPACK: '1' })
  const overrides = { '@scope/lib/sub': './adapter.cjs' }
  const host = { name: 'host' }
  const config = await withPhinbel(host, { overrides, exclude: ['@scope/lib/sub'] }).modifyConfig(
    {},
    context,
  )
  assert.ok(!config.transpilePackages.includes('@scope/lib'))
  assert.ok(!Object.keys(config.turbopack.rules).some((glob) => glob.includes('@scope/lib')))
  await assert.rejects(withPhinbel(host, { overrides }).modifyConfig({}, context), /package root/)
})

const esmOverrides = { 'server-dep': './server.cjs', 'named-dep': './named.mjs' }

async function esmFixture(root) {
  const server = join(root, 'node_modules/server-dep')
  const named = join(root, 'node_modules/named-dep')
  await mkdir(server, { recursive: true })
  await mkdir(named, { recursive: true })
  await writeFile(
    join(server, 'package.json'),
    JSON.stringify({
      name: 'server-dep',
      exports: {
        '.': { 'react-server': './server.mjs', default: './index.mjs' },
        './extra': './extra.mjs',
      },
    }),
  )
  await writeFile(join(server, 'server.mjs'), "const v = 'missed'; export { v as default }")
  await writeFile(join(server, 'index.mjs'), "export default 'missed'")
  await writeFile(join(server, 'extra.mjs'), "export default 'extra'")
  await writeFile(join(root, 'server.cjs'), "module.exports = 'server'")
  await writeFile(
    join(named, 'package.json'),
    JSON.stringify({
      name: 'named-dep',
      type: 'module',
      main: 'index.js',
    }),
  )
  await writeFile(join(named, 'index.js'), "export const value = 'missed'")
  await writeFile(join(root, 'named.mjs'), "export const value = 'named'")
}

test('Turbopack forwards default and named-only ES module exports without touching subpaths', async (t) => {
  t.mock.property(process, 'env', { ...process.env, TURBOPACK: '1' })
  const root = await mkdtemp(join(process.cwd(), 'upwind-fixture-'))
  t.after(() => rm(root, { recursive: true, force: true }))
  await esmFixture(root)
  const config = await withPhinbel(
    { name: 'host' },
    { root, overrides: esmOverrides },
  ).modifyConfig({}, context)
  for (const [source, file, expected] of [
    ['server-dep', 'server.mjs', { default: 'server' }],
    ['server-dep', 'index.mjs', { default: 'server' }],
    ['server-dep', 'extra.mjs', { default: 'extra' }],
    ['named-dep', 'index.js', { value: 'named' }],
  ]) {
    const glob = `**/node_modules/${source}/**/*.{js,cjs,mjs}`
    const [entry] = config.turbopack.rules[glob].loaders
    const resourcePath = join(root, 'node_modules', source, file)
    const forwarder = require(entry.loader).call(
      { resourcePath, getOptions: () => entry.options },
      await readFile(resourcePath, 'utf8'),
    )
    await writeFile(resourcePath, forwarder)
    assert.deepEqual({ ...(await import(pathToFileURL(resourcePath).href)) }, expected)
  }
})

test('overrides undo default externalization and reject explicit conflicts', async (t) => {
  t.mock.property(process, 'env', { ...process.env, TURBOPACK: '1' })
  const custom = withPhinbel({ name: 'host' }, { overrides: { bcrypt: './fallback.cjs' } })
  const base = { experimental: {}, transpilePackages: ['consumer'] }
  const config = await custom.modifyConfig({ ...base }, context)
  assert.ok(config.transpilePackages.includes('consumer'))
  assert.ok(config.transpilePackages.includes('bcrypt'))
  await assert.rejects(
    custom.modifyConfig({ ...base, serverExternalPackages: ['bcrypt'] }, context),
    /Remove bcrypt from serverExternalPackages/,
  )
})

test('webpack preserves project plugins and adds Phinbel only to server compilations', async (t) => {
  t.mock.property(process, 'env', { ...process.env, TURBOPACK: '' })
  const first = {}
  const host = {
    name: 'host',
    modifyConfig: () => ({ webpack: () => ({ plugins: [first] }) }),
  }
  const config = await withPhinbel(host).modifyConfig({}, context)
  assert.deepEqual(config.webpack({}, { isServer: false }).plugins, [first])
  assert.deepEqual(config.webpack({}, { isServer: true, dev: true }).plugins, [first])
  const plugins = config.webpack({}, { isServer: true }).plugins
  assert.equal(plugins.length, 2)
  assert.equal(plugins[0], first)
  assert.equal(typeof plugins[1].apply, 'function')
})

test('development and Upwind Node builds skip Workers rewrites', async (t) => {
  const host = withPhinbel({ name: 'test', modifyConfig: () => ({ applied: true }) })
  const dev = await host.modifyConfig({}, { ...context, phase: 'phase-development-server' })
  assert.deepEqual(dev, { applied: true })
  t.mock.property(process, 'env', { ...process.env, UPWIND_BUILD_TARGET: 'node' })
  assert.deepEqual(await host.modifyConfig({}, context), { applied: true })
})

// A throwing entry makes a missed rewrite fail during static generation.
// This uses the real JS fallback and the published Upwind adapter.
for (const bundler of ['turbopack', 'webpack']) {
  test(
    `next build --${bundler} hands the rewritten server route to Upwind`,
    {
      skip: process.env.PHINBEL_UPWIND_E2E !== '1',
      timeout: 240_000,
    },
    async (t) => {
      const root = await mkdtemp(join(process.cwd(), 'upwind-fixture-'))
      t.after(() => rm(root, { recursive: true, force: true }))
      await esmFixture(root)
      const consumer = join(root, 'node_modules/consumer')
      const dep = join(consumer, 'node_modules/fast-crc32c')
      await mkdir(join(dep, 'impls'), { recursive: true })
      await writeFile(
        join(consumer, 'package.json'),
        JSON.stringify({
          name: 'consumer',
          version: '1.0.0',
          main: 'index.js',
          dependencies: { 'fast-crc32c': '2.0.0', bcrypt: '6.0.0' },
        }),
      )
      await writeFile(
        join(consumer, 'index.js'),
        "module.exports = [require('fast-crc32c'), require('bcrypt')]",
      )
      const external = join(root, 'node_modules/bcrypt')
      await mkdir(external)
      await writeFile(
        join(external, 'package.json'),
        JSON.stringify({
          name: 'bcrypt',
          version: '6.0.0',
          main: 'index.js',
        }),
      )
      await writeFile(join(external, 'index.js'), "throw new Error('Next externalized bcrypt')")
      await writeFile(join(root, 'fallback.cjs'), "module.exports = 'override'")
      await writeFile(
        join(root, 'adapter.mjs'),
        `
      import upwind from '@stayingupwind/adapter'
      import { withPhinbel } from 'phinbel/upwind'
      export default withPhinbel(upwind, { overrides: ${JSON.stringify({ bcrypt: './fallback.cjs', ...esmOverrides })} })
    `,
      )
      await writeFile(
        join(dep, 'package.json'),
        JSON.stringify({
          name: 'fast-crc32c',
          version: '2.0.0',
          main: 'loader.js',
        }),
      )
      await writeFile(
        join(dep, 'loader.js'),
        "throw new Error('Phinbel missed the transitive dependency')",
      )
      await writeFile(
        join(dep, 'impls/js_crc32c.js'),
        await readFile(require.resolve('fast-crc32c/impls/js_crc32c.js')),
      )
      await mkdir(join(root, 'app/checksum'), { recursive: true })
      await writeFile(
        join(root, 'app/checksum/route.js'),
        `
      import pair from 'consumer'
      import server from 'server-dep'
      import extra from 'server-dep/extra'
      import { value } from 'named-dep'
      export const dynamic = 'force-static'
      export function GET() {
        return new Response([pair[0].calculate('123456789').toString(16), pair[1], server, value, extra].join(':'))
      }
    `,
      )
      await writeFile(
        join(root, 'next.config.mjs'),
        `
      import { createRequire } from 'node:module'
      export default {
        adapterPath: createRequire(import.meta.url).resolve('./adapter.mjs'),
        experimental: { cpus: 1 },
      }
    `,
      )
      await promisify(execFile)(
        process.execPath,
        [require.resolve('next/dist/bin/next'), 'build', '--' + bundler],
        {
          cwd: root,
          env: { ...process.env, NEXT_TELEMETRY_DISABLED: '1' },
          maxBuffer: 2 ** 22,
          signal: t.signal,
        },
      )
      const server = join(root, '.next/server')
      const body = (await readdir(server, { recursive: true })).find((file) =>
        file.endsWith('checksum.body'),
      )
      assert.ok(body, 'Next.js generated the checksum route')
      assert.equal(
        await readFile(join(server, body), 'utf8'),
        'e3069283:override:server:named:extra',
      )
      const bundle = JSON.parse(await readFile(join(root, '.arkor/bundle.json'), 'utf8'))
      assert.ok(Object.keys(bundle.functions).length)
    },
  )
}
