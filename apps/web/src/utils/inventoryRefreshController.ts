// apps/web/src/utils/inventoryRefreshController.ts
import {
  createInventoryRefreshLoop,
} from './manualInventoryRefreshLoop.ts'
import {
  createManualInventoryRefreshAction,
  isTerminalInventoryRun,
  type ManualInventoryRun,
  type ManualInventoryRequest,
} from './manualInventoryRefresh.ts'

export type InventoryRefreshState = {
  active: { connectionId: string; runId: string } | null
  run: ManualInventoryRun | null
  error: string | null
  busy: boolean
  generation: number
}

export type InventoryRefreshControllerDeps = {
  baseUrl: string
  request: ManualInventoryRequest
  action?: ReturnType<typeof createManualInventoryRefreshAction>
  sleep?: (ms: number) => Promise<void>
  now?: () => number
}

export class InventoryRefreshController {
  private active: { connectionId: string; runId: string } | null = null
  private run: ManualInventoryRun | null = null
  private error: string | null = null
  private busy = false
  private generation = 0
  private loop: ReturnType<typeof createInventoryRefreshLoop> | null = null
  private action: ReturnType<typeof createManualInventoryRefreshAction> | null = null
  private listeners = new Set<(s: InventoryRefreshState) => void>()
  private disposed = false

  private deps: InventoryRefreshControllerDeps
  constructor(deps: InventoryRefreshControllerDeps) { this.deps = deps }

  private emit() {
    const state: InventoryRefreshState = {
      active: this.active,
      run: this.run,
      error: this.error,
      busy: this.busy,
      generation: this.generation,
    }
    for (const l of this.listeners) l(state)
  }

  subscribe(listener: (s: InventoryRefreshState) => void): () => void {
    this.listeners.add(listener)
    listener(this.getState())
    return () => { this.listeners.delete(listener) }
  }

  getState(): InventoryRefreshState {
    return { active: this.active, run: this.run, error: this.error, busy: this.busy, generation: this.generation }
  }

  private ensureAction() {
    if (!this.action) {
      this.action =
        this.deps.action ??
        createManualInventoryRefreshAction(this.deps.baseUrl, this.deps.request)
    }
    return this.action
  }

  /** Public observe method for manual refresh triggering */
  async observe(): Promise<ManualInventoryRun | null> {
    return this.ensureAction().observe()
  }

  async start(connectionId: string) {
    const gen = this.generation
    this.busy = true
    this.emit()
    try {
      const action = this.ensureAction()
      const run = await action.start(connectionId, () => {}) as ManualInventoryRun
      if (this.disposed || gen !== this.generation) return // stale
      this.active = { connectionId, runId: run.runId }
      this.run = run
      this.error = null
      this.startLoop()
    } catch (e) {
      if (this.disposed || gen !== this.generation) return
      this.error = e instanceof Error ? e.message : 'Hiba'
      // Uncertain start (5xx, network, unreadable 2xx): the POST may have
      // reached the backend and created the run. Keep the retained id and
      // recover by observing the persisted run first instead of releasing it.
      const retained = this.ensureAction().active
      this.active = retained
      if (retained) {
        this.startLoop()
      }
    } finally {
      if (!this.disposed && gen === this.generation) {
        this.busy = false
        this.emit()
      }
    }
  }

  private startLoop() {
    if (this.loop) this.loop.stop()
    const thisCtrl = this
    const loop = createInventoryRefreshLoop({
      client: {
        get active() { return thisCtrl.active },
        observe: () => thisCtrl.ensureAction().observe(),
        advance: () => thisCtrl.ensureAction().advance(),
      },
      onRun: (run) => {
        if (this.disposed) return
        this.run = run
        if (isTerminalInventoryRun(run)) {
          this.active = null
          this.loop?.stop()
          this.loop = null
        }
        this.emit()
      },
      onError: (msg) => {
        if (this.disposed) return
        this.error = msg
        this.emit()
      },
      sleep: this.deps.sleep,
      now: this.deps.now,
    })
    this.loop = loop
    loop.start()
  }

  async adopt(connectionId: string, runId: string) {
    const gen = this.generation
    if (this.disposed) return

    const action = this.ensureAction()
    const run = await action.adopt(connectionId, runId)

    if (this.disposed || gen !== this.generation) return // stale

    if (!run) {
      // No resumable run to attach: clear any stale local attachment.
      this.active = null
      this.loop?.stop()
      this.loop = null
      this.run = null
      this.error = null
      this.emit()
      return
    }

    if (isTerminalInventoryRun(run)) {
      // Already terminal: display it, do not start the loop, never create a run.
      this.active = null
      this.loop?.stop()
      this.loop = null
      this.run = run
      this.error = null
      this.emit()
      return
    }

    this.active = { connectionId, runId }
    this.run = run
    this.error = null
    this.startLoop()
    this.emit()
  }

  resumeOnOpen() {
    // reload recovery handled by caller with connectionId
  }

  stop() {
    this.generation += 1
    this.loop?.stop()
    this.loop = null
    this.active = null
    this.busy = false
    this.emit()
  }

  dispose() {
    this.disposed = true
    this.stop()
    this.listeners.clear()
  }

  onLogout() { this.stop() }

  onAccountChange() {
    this.stop()
    this.run = null
    this.error = null
    this.emit()
  }
}
