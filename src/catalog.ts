import { createContext, useSyncExternalStore } from 'react'
import { modelKey } from './nativeComposer'
import { onServer, slotOf, raw } from './routes'
import type { CatalogModel } from './nativeComposer'

export type Catalog = { scope: string; revision: string; models?: CatalogModel[] }
type Snapshot = Catalog & { loading: boolean; failed: boolean }
type Fetch = (id: string) => Promise<Catalog>

// One store per server login, shared by all panes. The durable copy comes
// from the selected Codex environment, never a cross-server localStorage key.
export class ModelCatalog {
  private state: Snapshot
  private listeners = new Set<() => void>()
  private generation = 0
  private previewed = false
  offer(models?: CatalogModel[]) {
    if (!Array.isArray(models) || !models.length || this.state.loading || this.state.models?.length)
      return
    this.fresh = false
    this.publish({ ...this.state, models })
  }
  // A draft only reads the existing menu. A live connection verifies the
  // selection against model/list before the first turn.
  async preview(fetch: () => Promise<CatalogModel[]>) {
    if (this.previewed || this.state.loading || this.state.models?.length) return
    this.previewed = true
    const generation = this.generation
    try {
      const models = await fetch()
      if (generation === this.generation) this.offer(models)
    } catch {
      /* A provider may only supply a model list after attachment. */
    }
  }
  private readers = new Map<string, Fetch>()
  private programs = new Map<string, ModelCatalog>()
  forProgram(instance?: string) {
    if (!instance) return this
    let catalog = this.programs.get(instance)
    if (!catalog) {
      catalog = new ModelCatalog()
      this.programs.set(instance, catalog)
    }
    return catalog
  }
  bind(id: string, read: Fetch) {
    this.readers.set(id, read)
    return () => {
      if (this.readers.get(id) === read) this.readers.delete(id)
    }
  }
  constructor(
    initial?: Catalog,
    private readonly fetch: Fetch = (chatId) =>
      onServer(slotOf(chatId))<Catalog>('model_catalog', { chatId: raw(chatId) }),
  ) {
    this.state = { scope: '', revision: '', ...initial, loading: false, failed: false }
  }

  snapshot = () => this.state
  subscribe = (fn: () => void) => {
    this.listeners.add(fn)
    return () => {
      this.listeners.delete(fn)
    }
  }

  private publish(next: Snapshot) {
    this.state = next
    for (const notify of this.listeners) notify()
  }

  reset() {
    this.generation++
    this.previewed = false
    this.fresh = false
    this.publish({ scope: '', revision: '', loading: false, failed: false })
  }

  // A late history refresh cannot invalidate a newer, successfully read catalog.
  sync(known: string, change?: Catalog | null) {
    if (!change || this.state.revision !== known || change.revision === known) return
    this.generation++
    this.fresh = !!change.models?.length
    this.publish({
      ...change,
      loading: false,
      failed: false,
      models: change.models ?? (this.state.scope === change.scope ? this.state.models : undefined),
    })
  }

  get verified() {
    return this.fresh && !!this.state.models?.length
  }
  private fresh = true
  async warm(id: string, retry = false) {
    if (this.state.loading || (this.fresh && this.state.models?.length) || (this.state.failed && !retry))
      return
    const generation = ++this.generation
    this.publish({ ...this.state, loading: true, failed: false })
    try {
      const next = await (this.readers.get(id) ?? this.fetch)(id)
      if (generation !== this.generation) return
      if (!next.models?.length) throw Error('empty model catalog')
      this.fresh = true
      this.publish({ ...next, loading: false, failed: false })
    } catch {
      if (generation === this.generation) this.publish({ ...this.state, loading: false, failed: true })
    }
  }
}

export const CatalogContext = createContext<ModelCatalog | null>(null)

const noUpdates = () => () => {}
const empty = () => undefined
export function useCatalog(store: ModelCatalog | null) {
  return useSyncExternalStore(store?.subscribe ?? noUpdates, store?.snapshot ?? empty)
}
export function allowsImages(store: ModelCatalog | null | undefined, model?: string) {
  const list = store?.snapshot().models
  if (!list?.length) return true
  if (!model) return list.some((m) => m.images !== false)
  const key = modelKey(model)
  return list.find((m) => modelKey(m.id) === key || modelKey(m.name) === key)?.images !== false
}
export function useModelImages(store: ModelCatalog | null | undefined, model?: string) {
  return useSyncExternalStore(store?.subscribe ?? noUpdates, () => allowsImages(store, model))
}
