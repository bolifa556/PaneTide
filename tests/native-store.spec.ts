import { test, expect } from '@playwright/test'
import { mockIpc } from './ipc'

for (const fail of [false, true]) {
  test(
    'native migration ' +
      (fail ? 'retains old drafts on a failed readback' : 'moves and verifies drafts and attachments'),
    async ({ page }) => {
      await mockIpc(page)
      await page.goto('/')
      await page.locator('.station-row').first().waitFor()
      await page.evaluate(async () => {
        localStorage.setItem('panetide.test', '中文 ✓')
        await new Promise<void>((ok, no) => {
          const req = indexedDB.open('panetide-drafts', 1)
          req.onupgradeneeded = () => req.result.createObjectStore('pending')
          req.onsuccess = () => {
            const tx = req.result.transaction('pending', 'readwrite')
            const store = tx.objectStore('pending')
            store.put('draft text', 'fixture')
            store.put([{ name: 'photo', bytes: new Uint8Array([0, 255, 1]).buffer }], 'fixture.files')
            tx.oncomplete = () => {
              req.result.close()
              ok()
            }
            tx.onabort = () => no(tx.error)
          }
        })
      })
      await page.addInitScript((fail) => {
        const w = window as any
        const original = w.__TAURI_INTERNALS__.invoke
        const db = (w.testStore = new Map<string, Uint8Array>())
        w.__TAURI_INTERNALS__.metadata = {}
        w.__TAURI_INTERNALS__.invoke = async (cmd: string, args: any, ...rest: any[]) => {
          if (cmd === 'store_read') {
            if (!args.key) return new TextEncoder().encode('{}').buffer
            if (fail && args.key === 'd:fixture') return new ArrayBuffer(0)
            return db.get(args.key)?.buffer ?? new ArrayBuffer(0)
          }
          if (cmd === 'store_write') {
            const b = new Uint8Array(args)
            const i = b.indexOf(0)
            const key = new TextDecoder().decode(b.slice(0, i))
            db.set(key, b.slice(i + 1))
            return
          }
          return original(cmd, args, ...rest)
        }
      }, fail)
      await page.reload()
      if (fail) await expect(page.locator('[role=alert]')).toContainText('旧数据校验失败')
      else await page.locator('.station-row').first().waitFor()
      const info = await page.evaluate(async () => {
        const db = (window as any).testStore
        const count = await new Promise<number>((ok) => {
          const r = indexedDB.open('panetide-drafts')
          r.onsuccess = () => {
            const c = r.result.transaction('pending').objectStore('pending').count()
            c.onsuccess = () => ok(c.result)
          }
        })
        return {
          count,
          marked: db.has('p:panetide.migrated'),
          pref: new TextDecoder().decode(db.get('p:panetide.test')),
          files: Array.from(db.get('d:fixture.files')?.slice(-3) ?? []),
        }
      })
      expect(info.pref).toBe('中文 ✓')
      expect(info.count).toBe(fail ? 2 : 0)
      expect(info.marked).toBe(!fail)
      if (!fail) expect(info.files).toEqual([0, 255, 1])
    },
  )
}
