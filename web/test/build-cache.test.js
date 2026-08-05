// build-cache.js: what makes a build reusable, and what must never be reused.
const test = require('node:test')
const assert = require('node:assert')
const crypto = require('crypto')
const fs = require('fs')
const path = require('path')
const cache = require('../lib/build-cache')
const { tmp, clearEnv, FAKE_DOTNET } = require('../testkit/helpers')

// A fixture with the two build inputs plus a finished build tree to publish.
function fixture(root, { src = 'class Bot {}\n', csproj = '<Project/>\n', dll = 'binary' } = {}) {
  const dir = fs.mkdtempSync(path.join(root, 'side-'))
  const srcPath = path.join(dir, 'a.cs')
  const csprojPath = path.join(dir, 'solution.csproj')
  fs.writeFileSync(srcPath, src)
  fs.writeFileSync(csprojPath, csproj)
  const build = path.join(dir, 'build')
  const out = path.join(build, cache.OUTPUT_SUBDIR)
  fs.mkdirSync(out, { recursive: true })
  fs.writeFileSync(path.join(out, cache.DLL), dll)
  fs.writeFileSync(path.join(out, 'solution.runtimeconfig.json'), '{}')
  fs.writeFileSync(path.join(build, cache.BUILT_MARKER), '')
  return { inputs: { src: srcPath, csproj: csprojPath }, build, out, srcPath, csprojPath }
}

function cacheEnv(root, extra = {}) {
  const dir = path.join(root, 'cache')
  Object.assign(process.env, { DOTNET: FAKE_DOTNET, ARENA_BUILD_CACHE_DIR: dir, ...extra })
  cache.resetToolchain()
  return dir
}

function entries(dir) {
  try { return fs.readdirSync(dir).sort() } catch { return [] }
}

test.afterEach(() => { clearEnv(); cache.resetToolchain() })

test('the key tracks source bytes, not the path or mtime', () => {
  const root = tmp()
  cacheEnv(root)
  const one = fixture(root, { src: 'class A {}\n' })
  const two = fixture(root, { src: 'class B {}\n' })
  // Same bytes, different directory, and an mtime pushed a day into the past: an
  // mtime- or path-keyed cache would call these different builds.
  const same = fixture(root, { src: 'class A {}\n' })
  const old = new Date(Date.now() - 86400000)
  fs.utimesSync(same.srcPath, old, old)

  const k1 = cache.keyFor(one.inputs)
  assert.match(k1, /^[0-9a-f]{64}$/)
  assert.notEqual(k1, cache.keyFor(two.inputs), 'different sources must not share a key')
  assert.equal(k1, cache.keyFor(same.inputs), 'identical sources must share a key')
})

// The compiler flags are a module constant (they mirror match.sh's dotnet
// invocation), so no env can vary them — pin the key material itself instead, or
// a flag change could silently keep serving a differently-compiled binary.
test('the key is exactly the documented build material', () => {
  const root = tmp()
  cacheEnv(root, { FAKE_DOTNET_VERSION: '8.0.100' })
  const f = fixture(root, { src: 'class Pinned {}\n', csproj: '<Project/>\n' })
  const sha = (s) => crypto.createHash('sha256').update(s).digest('hex')
  const expected = sha([
    cache.CACHE_VERSION,
    cache.BUILD_FLAGS,
    '8.0.100',
    sha('class Pinned {}\n'),
    sha('<Project/>\n'),
  ].join('\n'))
  assert.equal(cache.keyFor(f.inputs), expected)
  assert.equal(cache.BUILD_FLAGS, 'build -c Release --nologo', 'must match mcp/runner/match.sh build_side')
})

test('the key tracks the csproj bytes', () => {
  const root = tmp()
  cacheEnv(root)
  const a = fixture(root, { csproj: '<Project><TargetFramework>net8.0</TargetFramework></Project>' })
  const b = fixture(root, { csproj: '<Project><TargetFramework>net9.0</TargetFramework></Project>' })
  assert.notEqual(cache.keyFor(a.inputs), cache.keyFor(b.inputs))
})

test('the key tracks the toolchain version', () => {
  const root = tmp()
  cacheEnv(root, { FAKE_DOTNET_VERSION: '8.0.100' })
  const f = fixture(root)
  const before = cache.keyFor(f.inputs)
  process.env.FAKE_DOTNET_VERSION = '8.0.401' // an SDK upgrade behind the same path
  cache.resetToolchain()
  assert.notEqual(before, cache.keyFor(f.inputs), 'a new SDK must not reuse the old SDK\'s build')
})

test('an unidentifiable toolchain disables caching entirely', () => {
  const root = tmp()
  cacheEnv(root, { DOTNET: path.join(root, 'no-such-dotnet') })
  const f = fixture(root)
  const key = cache.keyFor(f.inputs)
  assert.equal(key, null, 'no fingerprint means no key — not a shared "unknown" bucket')
  assert.equal(cache.lookup(key), null)
  assert.equal(cache.store(key, f.build), null)
  assert.deepEqual(entries(path.join(root, 'cache')), [])
})

test('ARENA_BUILD_CACHE=0 disables caching entirely', () => {
  const root = tmp()
  const dir = cacheEnv(root, { ARENA_BUILD_CACHE: '0' })
  const f = fixture(root)
  assert.equal(cache.keyFor(f.inputs), null)
  assert.deepEqual(entries(dir), [])
})

test('store then lookup returns a runnable dll with its sidecars', () => {
  const root = tmp()
  const dir = cacheEnv(root)
  const f = fixture(root, { dll: 'compiled-A' })
  const key = cache.keyFor(f.inputs)
  assert.equal(cache.lookup(key), null, 'first-ever build: nothing to reuse')

  const stored = cache.store(key, f.build)
  assert.equal(stored, path.join(dir, key, cache.DLL))
  assert.equal(fs.readFileSync(stored, 'utf8'), 'compiled-A')
  // `dotnet <dll>` needs the runtimeconfig beside it — the whole output is copied.
  assert.ok(fs.existsSync(path.join(dir, key, 'solution.runtimeconfig.json')))
  assert.equal(cache.lookup(key), stored)
})

// A hit hands out a long-lived agent command, so it must not depend on the entry
// still existing: the other side may compile for seconds, and prune() can evict
// the entry in that window.
test('checkout copies the build out of the cache, so eviction cannot break a caller', () => {
  const root = tmp()
  const dir = cacheEnv(root)
  const f = fixture(root, { dll: 'compiled-A' })
  const key = cache.keyFor(f.inputs)
  cache.store(key, f.build)

  const scratch = path.join(root, 'match', 'a')
  const dll = cache.checkout(key, scratch)
  assert.equal(dll, path.join(scratch, cache.OUTPUT_SUBDIR, cache.DLL), 'the caller gets its own copy')
  assert.ok(fs.existsSync(path.join(scratch, cache.OUTPUT_SUBDIR, 'solution.runtimeconfig.json')))
  // A copy is not a fresh build: it carries no .built marker, so it cannot be
  // re-published as one.
  assert.equal(fs.existsSync(path.join(scratch, cache.BUILT_MARKER)), false)
  assert.equal(cache.store(key, scratch), null)

  fs.rmSync(path.join(dir, key), { recursive: true, force: true }) // evicted mid-use
  assert.equal(fs.readFileSync(dll, 'utf8'), 'compiled-A', 'the copy survives its entry')
})

test('checkout on a miss returns null so the caller compiles', () => {
  const root = tmp()
  cacheEnv(root)
  const f = fixture(root)
  const scratch = path.join(root, 'match', 'a')
  assert.equal(cache.checkout(cache.keyFor(f.inputs), scratch), null)
  assert.equal(cache.checkout(null, scratch), null)
  assert.equal(fs.existsSync(scratch), false, 'nothing is materialised on a miss')
})

test('an entry without a dll is a miss, and store repairs it', () => {
  const root = tmp()
  const dir = cacheEnv(root)
  const f = fixture(root, { dll: 'compiled-A' })
  const key = cache.keyFor(f.inputs)
  fs.mkdirSync(path.join(dir, key), { recursive: true }) // hand-deleted / half-written entry
  assert.equal(cache.lookup(key), null, 'a bare entry dir must never count as a build')

  const stored = cache.store(key, f.build)
  assert.equal(fs.readFileSync(stored, 'utf8'), 'compiled-A')
  assert.equal(cache.lookup(key), stored)
})

test('an unfinished build (no .built marker) is not published', () => {
  const root = tmp()
  const dir = cacheEnv(root)
  const f = fixture(root)
  fs.rmSync(path.join(f.build, cache.BUILT_MARKER))
  const key = cache.keyFor(f.inputs)
  assert.equal(cache.store(key, f.build), null)
  assert.deepEqual(entries(dir), [], 'a dll a build was still writing must not be cached')
})

test('a build that produced no dll is not published', () => {
  const root = tmp()
  const dir = cacheEnv(root)
  const f = fixture(root)
  fs.rmSync(path.join(f.out, cache.DLL))
  const key = cache.keyFor(f.inputs)
  assert.equal(cache.store(key, f.build), null)
  assert.deepEqual(entries(dir), [])
})

test('concurrent publishes of one key: first wins, both usable, no temp left behind', () => {
  const root = tmp()
  const dir = cacheEnv(root)
  const first = fixture(root, { dll: 'from-first' })
  const second = fixture(root, { dll: 'from-second' })
  const key = cache.keyFor(first.inputs)
  assert.equal(key, cache.keyFor(second.inputs))

  const a = cache.store(key, first.build)
  const b = cache.store(key, second.build)
  assert.ok(a && b, 'both callers get a usable binary')
  assert.equal(a, b)
  assert.equal(fs.readFileSync(a, 'utf8'), 'from-first', 'the first writer\'s entry survives')
  assert.deepEqual(entries(dir), [key], 'no .tmp-* publish directory is left behind')
})

test('the cache keeps only MAX_ENTRIES, evicting the least recently used', () => {
  const root = tmp()
  const dir = cacheEnv(root)
  fs.mkdirSync(dir, { recursive: true })
  // MAX_ENTRIES pre-existing entries, oldest first by mtime.
  const old = []
  for (let i = 0; i < cache.MAX_ENTRIES; i++) {
    const name = `entry-${String(i).padStart(2, '0')}`
    fs.mkdirSync(path.join(dir, name), { recursive: true })
    fs.writeFileSync(path.join(dir, name, cache.DLL), name)
    const t = new Date(Date.now() - (cache.MAX_ENTRIES - i) * 60000)
    fs.utimesSync(path.join(dir, name), t, t)
    old.push(name)
  }
  const f = fixture(root, { src: 'class Newest {}\n' })
  const key = cache.keyFor(f.inputs)
  assert.ok(cache.store(key, f.build))

  const left = entries(dir)
  assert.equal(left.length, cache.MAX_ENTRIES, 'the cap is enforced on publish')
  assert.ok(left.includes(key), 'the just-published entry is kept')
  assert.ok(!left.includes(old[0]), 'the least recently used entry is evicted')
  assert.ok(left.includes(old[old.length - 1]), 'recently used entries are kept')
})

test('a cache hit is touched, so use — not insertion order — decides eviction', () => {
  const root = tmp()
  const dir = cacheEnv(root)
  fs.mkdirSync(dir, { recursive: true })
  const veteran = 'entry-veteran'
  fs.mkdirSync(path.join(dir, veteran), { recursive: true })
  fs.writeFileSync(path.join(dir, veteran, cache.DLL), 'old but loved')
  const ancient = new Date(Date.now() - 10 * 86400000)
  fs.utimesSync(path.join(dir, veteran), ancient, ancient)
  for (let i = 0; i < cache.MAX_ENTRIES - 1; i++) {
    const name = `filler-${String(i).padStart(2, '0')}`
    fs.mkdirSync(path.join(dir, name), { recursive: true })
    fs.writeFileSync(path.join(dir, name, cache.DLL), name)
    const t = new Date(Date.now() - (cache.MAX_ENTRIES - i) * 60000) // all newer than veteran
    fs.utimesSync(path.join(dir, name), t, t)
  }

  assert.ok(cache.lookup(veteran), 'the veteran entry is reused now')

  const f = fixture(root, { src: 'class Newest {}\n' })
  assert.ok(cache.store(cache.keyFor(f.inputs), f.build))
  assert.ok(entries(dir).includes(veteran), 'reuse must protect an entry from eviction')
})
