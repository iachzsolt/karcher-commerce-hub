import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import { createElement } from 'react'
import { renderToString } from 'react-dom/server'
import { MemoryRouter, Link } from 'react-router-dom'
import { GlobalInventoryRefreshIndicator } from '../src/components/GlobalInventoryRefreshIndicator.tsx'
import { InventoryRefreshContext } from '../src/context/InventoryRefreshContext.ts'

type State = { active: { connectionId: string; runId: string } | null; generation: number }

function makeController(initial: State) {
  let state = initial
  const listeners = new Set<(s: State) => void>()
  return {
    getState: () => state,
    setState: (s: State) => {
      state = s
      listeners.forEach((l) => l(state))
    },
    subscribe: (l: (s: State) => void) => {
      listeners.add(l)
      l(state)
      return () => listeners.delete(l)
    },
    onLogout: () => {
      state = { active: null, generation: state.generation }
      listeners.forEach((l) => l(state))
    },
  }
}

void describe('GlobalInventoryRefreshIndicator router hierarchy', () => {
  void it('idle renders nothing without throwing', () => {
    const c = makeController({ active: null, generation: 0 })
    const html = renderToString(
      createElement(MemoryRouter, null,
        createElement(InventoryRefreshContext.Provider, { value: c as any },
          createElement(GlobalInventoryRefreshIndicator),
        ),
      ),
    )
    assert.ok(!html.includes('global-inventory-refresh-indicator'))
  })

  void it('RUNNING renders progress text + Link href', () => {
    const c = makeController({ active: { connectionId: 'c', runId: 'r' }, generation: 1 })
    const html = renderToString(
      createElement(MemoryRouter, null,
        createElement(InventoryRefreshContext.Provider, { value: c as any },
          createElement(GlobalInventoryRefreshIndicator),
        ),
      ),
    )
    assert.ok(html.includes('Készletszinkronizáció fut'))
    assert.ok(html.includes('href="/allegro/settings"'))
  })

  void it('throws when rendered outside MemoryRouter', () => {
    const c = makeController({ active: { connectionId: 'c', runId: 'r' }, generation: 1 })
    assert.throws(() => renderToString(
      createElement(InventoryRefreshContext.Provider, { value: c as any },
        createElement(GlobalInventoryRefreshIndicator),
      ),
    ))
  })

  void it('terminal hides', () => {
    const c = makeController({ active: null, generation: 2 })
    const html = renderToString(
      createElement(MemoryRouter, null,
        createElement(InventoryRefreshContext.Provider, { value: c as any },
          createElement(GlobalInventoryRefreshIndicator),
        ),
      ),
    )
    assert.ok(!html.includes('global-inventory-refresh-indicator'))
  })

  void it('logout stops', () => {
    const c = makeController({ active: { connectionId: 'c', runId: 'r' }, generation: 1 })
    let html = renderToString(
      createElement(MemoryRouter, null,
        createElement(InventoryRefreshContext.Provider, { value: c as any },
          createElement(GlobalInventoryRefreshIndicator),
        ),
      ),
    )
    assert.ok(html.includes('global-inventory-refresh-indicator'))
    c.onLogout()
    html = renderToString(
      createElement(MemoryRouter, null,
        createElement(InventoryRefreshContext.Provider, { value: c as any },
          createElement(GlobalInventoryRefreshIndicator),
        ),
      ),
    )
    assert.ok(!html.includes('global-inventory-refresh-indicator'))
  })

  void it('navigation initialEntries works', () => {
    const c = makeController({ active: { connectionId: 'c', runId: 'r' }, generation: 1 })
    const html = renderToString(
      createElement(MemoryRouter, { initialEntries: ['/allegro/settings'] },
        createElement(InventoryRefreshContext.Provider, { value: c as any },
          createElement(GlobalInventoryRefreshIndicator),
        ),
      ),
    )
    assert.ok(html.includes('href="/allegro/settings"'))
  })
})
