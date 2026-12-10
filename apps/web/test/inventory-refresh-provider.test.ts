import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import { createElement } from 'react'
import { renderToString } from 'react-dom/server'
import {
  InventoryRefreshProvider,
  useInventoryRefreshController,
} from '../src/context/InventoryRefreshContext.ts'

function ControllerProbe() {
  const controller = useInventoryRefreshController()
  return createElement('span', {
    'data-has-controller': 'true',
    'data-generation': String(controller.getState().generation),
  })
}

function IndicatorProbe() {
  const controller = useInventoryRefreshController()
  const state = controller.getState()
  return createElement('span', {
    'data-indicator-active': String(state.active !== null),
  })
}

void describe('InventoryRefreshProvider wiring (authenticated app tree)', () => {
  void it('provides one controller instance to all consumers in the subtree', () => {
    const html = renderToString(
      createElement(
        InventoryRefreshProvider,
        null,
        createElement(ControllerProbe),
        createElement(IndicatorProbe),
      ),
    )

    assert.ok(
      html.includes('data-has-controller="true"'),
      'consumer inside the provider sees the controller',
    )
    assert.ok(
      html.includes('data-indicator-active="false"'),
      'indicator inside the provider sees the same provider',
    )
  })

  void it('throws InventoryRefreshProvider missing outside the provider (old hierarchy)', () => {
    assert.throws(
      () => renderToString(createElement(ControllerProbe)),
      /InventoryRefreshProvider missing/
    )
  })

  void it('creates the controller once per provider mount (no duplicates)', () => {
    const generations: number[] = []
    renderToString(
      createElement(
        InventoryRefreshProvider,
        null,
        createElement(function Probe() {
          const c = useInventoryRefreshController()
          generations.push(c.getState().generation)
          return createElement('span')
        }),
      ),
    )

    assert.equal(generations.length, 1, 'controller created exactly once')
    assert.equal(generations[0], 0)
  })
})
