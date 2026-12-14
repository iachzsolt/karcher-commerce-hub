/**
 * Production-safety regression: runtime code must expose no test hooks that
 * could replace the Allegro session, the Allegro HTTP client or the
 * publication reader. Tests inject behaviour through the existing adapter
 * parameters (inventory sync adapter, publication adapter, task fetcher),
 * never through mutable module state in allegro-auth.ts.
 */
import assert from 'node:assert/strict'
import { readdirSync, readFileSync } from 'node:fs'
import { describe, it } from 'node:test'

const srcDirectory = new URL('../src/', import.meta.url)
const runtimeSources = readdirSync(srcDirectory)
  .filter(name => name.endsWith('.ts'))
  .map(name => ({ name, text: readFileSync(new URL(name, srcDirectory), 'utf8') }))

describe('allegro-auth exposes no production test hooks', () => {
  void it('exports no setter, mock or test-only override', async () => {
    const auth = await import('../src/allegro-auth.ts')
    const exported = Object.keys(auth)
    assert.ok(exported.includes('allegroAuth'), 'sanity: the module loaded')
    const suspicious = exported.filter(name => /ForTest$|^mock|^set[A-Z]|Override$/.test(name))
    assert.deepEqual(suspicious, [])
  })

  void it('does not export the session, the Allegro HTTP client or the publication reader', async () => {
    const auth = await import('../src/allegro-auth.ts')
    for (const name of ['getCurrentSession', 'allegroFetch', 'readAllegroPublication', 'currentSession']) {
      assert.equal(name in auth, false, `${name} must stay module-private`)
    }
  })

  void it('exported bindings cannot be replaced at runtime', async () => {
    const auth = await import('../src/allegro-auth.ts') as Record<string, unknown>
    assert.throws(() => { auth.executeAllegroPublicationTarget = async () => ({}) }, TypeError)
    assert.throws(() => { auth.allegroAuth = null }, TypeError)
  })

  void it('the Allegro client and publication reader are fixed declarations, not swappable variables', () => {
    const auth = runtimeSources.find(source => source.name === 'allegro-auth.ts')
    assert.ok(auth)
    assert.match(auth.text, /^async function allegroFetch\(/m)
    assert.match(auth.text, /^async function readAllegroPublication\(/m)
    assert.doesNotMatch(auth.text, /^(let|var)\s+\w*(allegroFetch|ReadAllegroPublication|readAllegroPublication)\b/im)
  })

  void it('no runtime module defines test-only hooks', () => {
    const offenders = runtimeSources
      .filter(source => /\b\w+ForTest\b|\bmockAllegro\w*|\bmockReadAllegro\w*/.test(source.text))
      .map(source => source.name)
    assert.deepEqual(offenders, [])
  })
})
