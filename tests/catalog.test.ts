import { expect, it, vi } from 'vitest'
import { ModelCatalog, type Catalog } from '../src/catalog'

const snapshot = (revision: string, scope = 'shared'): Catalog => ({
  revision,
  scope,
  models: [
    {
      id: revision,
      name: revision,
      description: '',
      efforts: ['low'],
      defaultEffort: 'low',
      speeds: [],
    },
  ],
})
it('warms all panes once and does not expire a valid catalog on a timer', async () => {
  const fetch = vi.fn(async () => snapshot('a'))
  const store = new ModelCatalog(undefined, fetch)
  await Promise.all(Array.from({ length: 9 }, (_, i) => store.warm('chat' + i)))
  await store.warm('reopened', true)
  const nextLogin = new ModelCatalog(store.snapshot(), fetch)
  await nextLogin.warm('other-profile')
  expect(fetch).toHaveBeenCalledTimes(1)
  expect(nextLogin.snapshot().models?.[0].id).toBe('a')
})
it('keeps a same-provider menu during refresh failures and immediately forgets it on tenant changes', async () => {
  const fetch = vi.fn().mockRejectedValueOnce(Error('offline')).mockResolvedValueOnce(snapshot('b'))
  const store = new ModelCatalog(snapshot('a'), fetch)
  store.sync('a', { scope: 'shared', revision: 'b' })
  await store.warm('one')
  expect(store.snapshot()).toMatchObject({ failed: true, models: snapshot('a').models })
  await store.warm('two')
  expect(fetch).toHaveBeenCalledTimes(1)
  await store.warm('one', true)
  expect(store.snapshot().models).toEqual(snapshot('b').models)
  store.sync('b', { scope: 'another account', revision: 'c' })
  expect(store.snapshot().models).toBeUndefined()
})
it('ignores late requests across revisions and shares an update read by a different device', async () => {
  let finish!: (value: Catalog) => void
  const fetch = vi.fn(
    () =>
      new Promise<Catalog>((resolve) => {
        finish = resolve
      }),
  )
  const store = new ModelCatalog({ scope: 'shared', revision: 'a' }, fetch)
  const delayed = store.warm('chat')
  store.sync('a', snapshot('b'))
  finish(snapshot('a'))
  await delayed
  store.sync('a', snapshot('stale'))
  await store.warm('another')
  expect(fetch).toHaveBeenCalledTimes(1)
  expect(store.snapshot().models).toEqual(snapshot('b').models)
})
