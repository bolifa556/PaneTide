import { expect, test, type Page } from '@playwright/test'
import { leaveSettings, mockIpc, startChat } from './ipc'

const field = (page: Page) => page.locator('.pane.active .thread-main textarea')
const open = (page: Page) => page.locator('.nav-actions > button').first().click()
const calls = (page: Page) => page.evaluate(() => (window as any).launchCalls || [])
const image = {
  name: 'example.png',
  mimeType: 'image/png',
  buffer: Buffer.from(
    'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=',
    'base64',
  ),
}
async function shot(page: Page, name: string) {
  if (process.env.PT_REVIEW && test.info().project.name === 'mac-webkit') {
    await page.mouse.move(4, 440)
    await page.waitForTimeout(280)
    await page.screenshot({ path: process.env.PT_REVIEW + '/' + name + '.png' })
  }
}
async function connect(page: Page) {
  await mockIpc(page)
  await page.goto('/')
  await page.locator('.welcome-add').click()
  await page.locator('.quick-host:enabled').first().click()
  await leaveSettings(page)
  await expect(page.locator('.agent-picker')).toHaveCount(0)
}
test('quit retries a failed draft even without another keystroke and never sends it', async ({
  page,
}) => {
  await connect(page)
  await open(page)
  await expect(field(page)).toBeEditable()
  await page.evaluate(() => {
    const w = window as any
    w.failDraft = true
    const put = IDBObjectStore.prototype.put
    IDBObjectStore.prototype.put = function (value, key) {
      if (w.failDraft && String(key).endsWith('.outbox'))
        throw new DOMException('full', 'QuotaExceededError')
      return put.call(this, value, key)
    }
  })
  await field(page).fill('保留这条草稿')
  await expect(page.getByText('草稿或待发送消息未保存')).toBeVisible()
  expect(await page.evaluate(() => (window as any).panetideFlush())).toBe(false)
  await expect(field(page)).toHaveValue('保留这条草稿')
  expect(
    await page.evaluate(() => {
      const w = window as any
      w.failDraft = false
      return w.panetideFlush()
    }),
  ).toBe(true)
  await expect(page.getByText('草稿或待发送消息未保存')).toHaveCount(0)
  await page.reload()
  await expect(field(page)).toHaveValue('保留这条草稿')
  expect(await calls(page)).toEqual([])
})
test('one local draft per project, an independent split and no launches before first submit', async ({
  page,
}) => {
  await connect(page)
  await open(page)
  await field(page).fill('普通对话的草稿')
  await page.locator('.new-chat input[type=file]').setInputFiles(image)
  await expect(page.getByLabel('移除 example.png')).toBeVisible()
  await expect(page.locator('.pane-bar [aria-label=移出工作区]')).toHaveCount(0)
  await expect(page.locator('.pane-bar .agent-stamp img')).toHaveAttribute('src', /codex-color/)
  await shot(page, 'compose')
  const first = page.getByLabel('新建对话 PaneTide设计', { exact: true })
  const second = page.getByLabel('新建对话 客户端体验优化', { exact: true })
  await page.getByRole('button', { name: 'PaneTide设计', exact: true }).hover()
  await first.click()
  await expect(field(page)).toHaveValue('')
  await field(page).fill('在这个项目里继续')
  await page.getByRole('button', { name: '客户端体验优化', exact: true }).hover()
  await second.click()
  await expect(field(page)).toHaveValue('')
  await field(page).fill('另一个项目')
  await page.getByRole('button', { name: 'PaneTide设计', exact: true }).hover()
  await first.click()
  await expect(field(page)).toHaveValue('在这个项目里继续')
  await page.keyboard.press('Meta+Alt+ArrowRight')
  await expect(page.locator('.pane')).toHaveCount(2)
  await field(page).fill('分屏独立草稿')
  await shot(page, 'compose-split')
  await page.locator('.pane.active').getByLabel('对话操作').click()
  await page.getByRole('menuitem', { name: '移出工作区' }).click()
  await page.keyboard.press('Meta+n')
  await expect(field(page)).toHaveValue('普通对话的草稿')
  expect(await calls(page)).toEqual([])
  await page.reload()
  await expect(field(page)).toHaveValue('普通对话的草稿')
  await expect(page.getByLabel('移除 example.png')).toBeVisible()
  await page.getByRole('button', { name: 'PaneTide设计', exact: true }).hover()
  await first.click({ button: 'right' })
  await page.getByRole('menuitem', { name: /PaneTide设计 · Codex/ }).click()
  await expect(field(page)).toHaveValue('分屏独立草稿')
  await page.getByRole('button', { name: 'PaneTide设计', exact: true }).hover()
  await first.click()
  await expect(field(page)).toHaveValue('在这个项目里继续')
  await page.getByRole('button', { name: '客户端体验优化', exact: true }).hover()
  await second.click()
  await expect(field(page)).toHaveValue('另一个项目')
  expect(await calls(page)).toEqual([])
})
test('first submit is single flight, moves attachments and survives failure without duplicates', async ({
  page,
}) => {
  await connect(page)
  await open(page)
  await field(page).fill('请帮我看一下这份设计')
  await page.locator('.new-chat input[type=file]').setInputFiles('src-tauri/icons/icon.png')
  await page.evaluate(() => {
    ;(window as any).createError = '离线'
  })
  await field(page).press('Enter')
  await expect(page.locator('.new-chat .thread-state')).toContainText('保留草稿')
  await expect(field(page)).toHaveValue('请帮我看一下这份设计')
  await page.evaluate(() => {
    const w = window as any
    w.createError = ''
    w.uploadBarrier = new Promise((r) => (w.releaseUpload = r))
    w.createBarrier = new Promise((r) => (w.releaseCreate = r))
  })
  await field(page).press('Enter')
  await page.keyboard.press('Enter')
  await expect(page.locator('.pt-pending')).toHaveCount(1)
  await page.evaluate(() => (window as any).releaseCreate())
  await expect(page.locator('.new-chat')).toHaveCount(0)
  await expect(page.locator('.pt-starting')).toContainText('正在上传')
  await expect(page.locator('.pt-pending img')).toHaveCount(1)
  await expect
    .poll(() => page.locator('.pt-pending img').evaluate((el: HTMLImageElement) => el.naturalWidth))
    .toBeGreaterThan(1)
  await expect(page.getByLabel('预览 icon.png')).toBeVisible()
  await expect(page.getByText('正在上传附件', { exact: true })).toHaveCount(1)
  await shot(page, 'upload')
  await page.evaluate(() => (window as any).releaseUpload())
  await expect(page.locator('.thread-approval')).toHaveCount(1)
  await expect(page.locator('.thread-question')).toHaveCount(1)
  expect(
    await page.evaluate(() => {
      const w = window as any
      return [
        w.created.length,
        w.inputs.filter((i: any) => i.op === 'send').length,
        w.attachments.length,
      ]
    }),
  ).toEqual([1, 1, 1])
  await open(page)
  await expect(field(page)).toHaveValue('')
  await expect(page.locator('.new-chat .thread-files img')).toHaveCount(0)
})
test('broken attachment preserves the rest of the local draft, blocks silent send', async ({ page }) => {
  await connect(page)
  await open(page)
  await field(page).fill('文字保留')
  await page
    .locator('.new-chat input[type=file]')
    .setInputFiles([image, { ...image, name: 'second.png' }])
  await expect(page.getByLabel('移除 second.png')).toBeVisible()
  await page.waitForTimeout(250)
  await page.evaluate(
    async () =>
      await new Promise<void>((resolve, reject) => {
        const db = indexedDB.open('panetide-drafts')
        db.onsuccess = () => {
          const tx = db.result.transaction('pending', 'readwrite')
          const store = tx.objectStore('pending')
          const req = store.getAllKeys()
          req.onsuccess = () => store.delete(req.result.find((k) => String(k).includes('.outbox.'))!)
          tx.oncomplete = () => resolve()
          tx.onabort = () => reject()
        }
      }),
  )
  await page.reload()
  await expect(field(page)).toHaveValue('文字保留')
  await expect(page.locator('[data-missing=true]')).toHaveCount(1)
  await expect(page.locator('.new-chat .thread-files img')).toHaveCount(1)
  await expect(page.getByLabel('发送', { exact: true })).toBeDisabled()
  await page.locator('[data-missing=true] button').click()
  await expect(page.getByLabel('发送', { exact: true })).toBeEnabled()
  expect(await calls(page)).toEqual([])
})

test('switch from a server to a personal agent before launch, text and files follow only the chosen instance', async ({
  page,
}) => {
  await page.addInitScript(() => {
    ;(window as any).localPrograms = [
      {
        kind: 'codex',
        key: 'desktop',
        path: '/Applications/Codex.app',
        name: 'Codex',
        version: '0.180',
        problem: '',
      },
    ]
  })
  await connect(page)
  await page.getByLabel('选择 Agent 新建对话').click()
  await page.locator('.agent-options [role=group]').last().getByRole('menuitem').click()
  await field(page).fill('在本机上查看')
  await page.locator('.new-chat input[type=file]').setInputFiles(image)
  await page.getByLabel('选择对话 Agent').click()
  await shot(page, 'compose-target')
  await page.getByRole('group', { name: '本机' }).getByRole('menuitem').click()
  await expect(field(page)).toHaveValue('在本机上查看')
  await expect(page.getByLabel('移除 example.png')).toBeVisible()
  expect(await calls(page)).toEqual([])
  await field(page).press('Enter')
  await expect(page.locator('.thread-approval')).toHaveCount(1)
  await expect(page.locator('.thread-question')).toHaveText('在本机上查看')
  const actual = await calls(page)
  expect(actual.filter((v: string) => v !== 'model_catalog')).toEqual([
    'station_open',
    'station_index',
    'attach',
    'upload_attachment',
  ])
  expect(await page.evaluate(() => (window as any).stationUse.program)).toBe('desktop')
})
test('cached choices stay local and a slow first send never takes another pane', async ({ page }) => {
  await connect(page)
  await open(page)
  await startChat(page)
  await expect.poll(() => page.evaluate(() => (window as any).modelCalls)).toBe(1)
  await open(page)
  const before = await calls(page)
  await field(page).fill('保持焦点')
  await page.locator('.new-chat .permission-button').click()
  await page.getByRole('button', { name: /^帮我批准/ }).click()
  await page.locator('.new-chat .model-trigger').click()
  await page.locator('.model-name').click()
  await page.locator('.model-options .model-option').last().click()
  await expect(page.locator('.new-chat .model-trigger')).toContainText('Test Next')
  await page.keyboard.press('Escape')
  await shot(page, 'compose-known')
  expect(await calls(page)).toEqual(before)
  await page.evaluate(() => {
    const w = window as any
    w.createBarrier = new Promise((r) => (w.releaseCreate = r))
  })
  await field(page).press('Enter')
  await expect(page.locator('.new-chat .pt-pending')).toHaveCount(1)
  await page.locator('[data-chat=chat0]').first().click()
  await page.evaluate(() => (window as any).releaseCreate())
  await expect
    .poll(() => page.evaluate(() => (window as any).inputs.find((m: any) => m.op === 'send')))
    .toMatchObject({ text: '保持焦点', access: 'auto', model: 'test-next' })
  await expect(page.locator('#pane-chat0')).toHaveClass(/active/)
  await expect(page.locator('.retained-terminal .thread-approval')).toHaveCount(1)
})
test('an unrecognized CLI cannot consume a draft on trust or an arbitrary prompt', async ({ page }) => {
  await page.addInitScript(() => {
    ;(window as any).localPrograms = [
      { kind: 'custom', key: 'cli', path: '/bin/example', name: '其他 CLI', version: '1', problem: '' },
    ]
  })
  await mockIpc(page)
  await page.goto('/')
  await page.getByLabel('选择 Agent 新建对话').click()
  await page.getByRole('menuitem', { name: '其他 CLI' }).click()
  await field(page).fill('不要发到授权提示里')
  expect(await calls(page)).toEqual([])
  await field(page).press('Enter')
  await expect(page.locator('.pt-first-pty')).toBeVisible()
  const wrote = () =>
    page.evaluate(() => (window as any).stats.writes.filter((v: string) => v.includes('授权提示')))
  await page.evaluate(() =>
    (window as any).terminalOutput('\x1b[2J\x1b[HDo you trust this folder?\r\n❯ 1. Yes, proceed'),
  )
  await page.waitForTimeout(280)
  expect(await wrote()).toEqual([])
  await page.evaluate(() =>
    (window as any).terminalOutput(
      '\x1b[2J\x1b[H──────────\r\n❯ \r\n──────────\r\n? for shortcuts\x1b[2;3H',
    ),
  )
  await page.waitForTimeout(200)
  expect(await wrote()).toHaveLength(0)
  await page.getByRole('button', { name: '发送到终端' }).click()
  await expect.poll(wrote).toHaveLength(1)
  await expect(page.locator('.pt-first-pty')).toHaveCount(0)
})
async function personal(page: Page) {
  await page.addInitScript(() => {
    ;(window as any).localPrograms = [
      {
        kind: 'codex',
        key: 'desktop',
        path: '/Applications/Codex.app',
        name: 'Codex',
        version: '0.180',
        problem: '',
      },
    ]
  })
  await connect(page)
  await page.getByLabel('选择 Agent 新建对话').click()
  await page.getByRole('group', { name: '本机' }).getByRole('menuitem').click()
}
for (const local of [false, true]) {
  const title = local ? 'personal' : 'SSH'
  test(
    title +
      ' sign-in failure links to its own device and keeps the first draft until explicit resubmission',
    async ({ page }) => {
      if (local) await personal(page)
      else {
        await connect(page)
        await open(page)
      }
      await field(page).fill('登录后仍要由我决定发送')
      await page.locator('.new-chat input[type=file]').setInputFiles(image)
      await page.evaluate(() => {
        ;(window as any).refuseLaunch = 76
      })
      await field(page).press('Enter')
      await expect(page.locator('.thread-state')).toContainText('需要登录')
      await expect(field(page)).toHaveValue('登录后仍要由我决定发送')
      await expect(page.getByLabel('移除 example.png')).toBeVisible()
      await shot(page, 'auth-' + title)
      await page.getByRole('button', { name: '管理 Agent', exact: true }).click()
      await expect(
        page.locator(local ? '.machine-detail' : '.remote-detail:not(.machine-detail)'),
      ).toBeVisible()
      await page.keyboard.press('Escape')
      await expect(page.locator('.remote-detail')).toHaveCount(0)
      await page.keyboard.press('Escape')
      await page.evaluate(() => {
        ;(window as any).refuseLaunch = 0
      })
      await page.locator('.thread-state').getByRole('button', { name: '重新连接' }).click()
      await expect(page.locator('.thread-state')).toHaveCount(0)
      await expect(field(page)).toHaveValue('登录后仍要由我决定发送')
      await expect(page.locator('.pt-pending')).toHaveCount(0)
      expect((await calls(page)).filter((s: string) => s === 'attach')).toHaveLength(2)
      expect(await calls(page)).not.toContain('upload_attachment')
      await field(page).press('Enter')
      await expect(page.locator('.thread-approval')).toHaveCount(1)
      await expect(page.locator('.thread-question')).toHaveText('登录后仍要由我决定发送')
      expect((await calls(page)).filter((s: string) => s === 'upload_attachment')).toHaveLength(1)
    },
  )
  test(
    title + ' two simultaneous first posts share one route and keep their target panes',
    async ({ page }) => {
      if (local) await personal(page)
      else {
        await connect(page)
        await open(page)
      }
      await expect(page.locator('[role=menu][data-state=open]')).toHaveCount(0)
      await field(page).click()
      await field(page).fill('第一份输入')
      await page.keyboard.press('Meta+Alt+ArrowRight')
      await expect(page.locator('.new-chat')).toHaveCount(2)
      await field(page).fill('第二份输入')
      await page.evaluate(() => {
        const w = window as any
        w.createBarrier = w.stationBarrier = new Promise((r) => (w.releaseCreate = r))
      })
      await field(page).press('Enter')
      await expect(page.locator('.pt-pending')).toHaveCount(1)
      await page.locator('.pane:not(.active) textarea').press('Enter')
      await expect(page.locator('.pt-pending')).toHaveCount(2)
      await page.evaluate(() => (window as any).releaseCreate())
      await expect(page.locator('.thread-approval')).toHaveCount(2)
      await expect(page.locator('.thread-question')).toHaveText(['第一份输入', '第二份输入'])
      if (local) expect((await calls(page)).filter((v: string) => v === 'station_open')).toHaveLength(1)
      const ids = await page
        .locator('.pane')
        .evaluateAll((rows) => rows.map((t) => t.getAttribute('data-id')))
      expect(new Set(ids).size).toBe(2)
    },
  )
}
test('a failed first device registration releases only the route it created', async ({ page }) => {
  await personal(page)
  await page.evaluate(() => {
    ;(window as any).stationError = '设备存储不可用'
  })
  await field(page).fill('保存失败请保留')
  await field(page).press('Enter')
  await expect(page.locator('.new-chat .thread-state')).toContainText('设备存储不可用')
  await expect(field(page)).toHaveValue('保存失败请保留')
  expect(
    await page.evaluate(() => {
      const w = window as any
      return w.closedSlots?.includes(w.stationUse.id)
    }),
  ).toBe(true)
  await page.evaluate(() => {
    ;(window as any).stationError = undefined
  })
  await field(page).press('Enter')
  await expect(page.locator('.thread-question')).toHaveText('保存失败请保留')
})

test('empty server account remains empty across connecting, writing and reloading a local page', async ({
  page,
}) => {
  await page.addInitScript(() => {
    ;(window as any).blankAccount = true
  })
  await connect(page)
  await expect(page.locator('[data-chat]')).toHaveCount(0)
  await open(page)
  await field(page).fill('没有服务器占位对话')
  await page.evaluate(() => (window as any).panetideFlush())
  await page.reload()
  await expect(field(page)).toHaveValue('没有服务器占位对话')
  await expect(page.locator('[data-chat]')).toHaveCount(0)
  expect(await calls(page)).toEqual([])
  await field(page).press('Enter')
  await expect(page.locator('.thread-approval')).toHaveCount(1)
  await expect(page.locator('[data-chat]')).toHaveCount(1)
  expect(await page.evaluate(() => (window as any).created.length)).toBe(1)
})

for (const older of [false, true])
  test(
    'personal drafts stay attached on rename and reload · ' +
      (older ? 'existing account' : 'new account'),
    async ({ page }) => {
      await personal(page)
      await startChat(page)
      await field(page).fill('重命名后继续编辑')
      await page.locator('.thread-main input[type=file]').setInputFiles(image)
      await expect(page.getByLabel('移除 example.png')).toBeVisible()
      const id = await page.locator('.pane.active').getAttribute('data-id')
      await page.evaluate(() => (window as any).panetideFlush())
      if (older) {
        await page.evaluate(async (id) => {
          const key = Object.keys(localStorage).find((k) => k.endsWith('.servers'))!
          const slots = JSON.parse(localStorage.getItem(key)!)
          const station = slots.find((s: any) => s.station)
          station.address = 'MacBook Pro · Codex:0'
          station.user = 'MacBook Pro'
          localStorage.setItem(key, JSON.stringify(slots))
          const current =
            'draft.' +
            JSON.stringify(station.id) +
            '.' +
            JSON.stringify([station.binding.device, station.binding.program, id])
          const prior =
            'draft.' +
            JSON.stringify(station.id) +
            '.' +
            JSON.stringify(['MacBook Pro · Codex', 0, 'MacBook Pro', '', id])
          await new Promise<void>((resolve, reject) => {
            const req = indexedDB.open('panetide-drafts', 1)
            req.onsuccess = () => {
              const tx = req.result.transaction('pending', 'readwrite')
              tx.oncomplete = () => {
                req.result.close()
                resolve()
              }
              tx.onabort = () => reject(tx.error)
              const store = tx.objectStore('pending')
              const read = store.openCursor(IDBKeyRange.bound(current, current + '/'))
              read.onsuccess = () => {
                const item = read.result
                if (!item) return
                store.put(item.value, prior + String(item.key).slice(current.length))
                item.delete()
                item.continue()
              }
            }
          })
        }, id)
        await page.reload()
        await expect(field(page)).toHaveValue('重命名后继续编辑')
      }
      const before = await calls(page)
      await page.getByRole('button', { name: '设备管理', exact: true }).first().click()
      await page.locator('.station-row').first().click()
      await page.getByLabel('编辑本机名称').click()
      await page.getByLabel('本机名称', { exact: true }).fill('新的名称')
      await page.getByLabel('保存本机名称').click()
      await expect(page.locator('.machine-name')).toHaveText('新的名称')
      await page.keyboard.press('Escape')
      await page.keyboard.press('Escape')
      await expect(field(page)).toHaveValue('重命名后继续编辑')
      await expect(page.getByLabel('移除 example.png')).toBeVisible()
      expect(await calls(page)).toEqual(before)
      await page.reload()
      await expect(field(page)).toHaveValue('重命名后继续编辑')
      await expect(page.getByLabel('移除 example.png')).toBeVisible()
      expect(await calls(page)).not.toContain('upload_attachment')
    },
  )

test('discard releases only this image and editor, empty splits leave no rows or agent activity', async ({
  page,
}) => {
  await connect(page)
  await open(page)
  await field(page).fill('保留第一份')
  await page.locator('.new-chat input[type=file]').setInputFiles(image)
  const slots = async () =>
    page.evaluate(async () => {
      await (window as any).panetideFlush()
      const rows = Object.values(localStorage)
        .map((s) => {
          try {
            return JSON.parse(s)?.pages
          } catch {
            return null
          }
        })
        .find(Array.isArray)
      const keys = await new Promise<IDBValidKey[]>((ok, fail) => {
        const req = indexedDB.open('panetide-drafts', 1)
        req.onsuccess = () => {
          const db = req.result
          const list = db.transaction('pending').objectStore('pending').getAllKeys()
          list.onsuccess = () => {
            db.close()
            ok(list.result)
          }
          list.onerror = () => fail(list.error)
        }
      })
      return [rows?.length, keys.filter((k) => String(k).includes('.outbox')).length]
    })
  await expect.poll(slots).toEqual([1, 2])
  for (let i = 0; i < 12; i++) {
    await page.keyboard.press('Meta+Alt+ArrowRight')
    await expect(page.locator('.new-chat')).toHaveCount(2)
    await page.locator('.pane.active').getByLabel('对话操作').click()
    await page.getByRole('menuitem', { name: '移出工作区' }).click()
    await expect(page.locator('.new-chat')).toHaveCount(1)
  }
  await expect.poll(slots).toEqual([1, 2])
  await page.keyboard.press('Meta+Alt+ArrowRight')
  await field(page).fill('仅清理这份')
  await page.locator('.pane.active .new-chat input[type=file]').setInputFiles(image)
  await expect.poll(slots).toEqual([2, 4])
  const discard = async () => {
    await page.locator('.pane.active').getByLabel('对话操作').click()
    await page.getByRole('menuitem', { name: '丢弃草稿' }).click()
  }
  await discard()
  await expect.poll(slots).toEqual([1, 2])
  await expect(field(page)).toHaveValue('保留第一份')
  await discard()
  await expect.poll(slots).toEqual([0, 0])
  expect(await calls(page)).toEqual([])
})

test('Codex draft opens policy, mode and workspace actions before the first turn', async ({ page }) => {
  await page.addInitScript(() => {
    const w = window as any
    w.directFolders = true
    w.menuSkills = {
      default: [
        { name: 'review', label: '审查', description: '检查代码变更' },
        {
          name: 'docs',
          label: '创建文档',
          pluginId: 'docs',
          plugin: 'Documents',
          pluginDescription: '创建和编辑文档',
          color: '#4279dc',
        },
        { name: 'export', label: '导出', pluginId: 'docs', plugin: 'Documents' },
        {
          name: 'read-pdf',
          label: '阅读 PDF',
          pluginId: 'pdf',
          plugin: 'PDF',
          pluginDescription: '阅读和处理 PDF 文件',
          color: '#ed6570',
        },
      ],
    }
  })
  await connect(page)
  await open(page)
  const draft = page.locator('.new-chat')
  const access = draft.locator('.permission-button')
  const mode = draft.locator('.mode-button')
  await expect(access).toBeEnabled()
  await expect(mode).toBeEnabled()
  await expect(access.locator('.pt-field-chevron')).toBeVisible()
  await expect(mode.locator('.pt-field-chevron')).toBeVisible()
  await access.click()
  const choices = page.locator('.pt-agent-options')
  await expect(choices.locator('[aria-pressed=true]')).toContainText('只读')
  await choices.getByRole('button', { name: /^请求批准/ }).click()
  await mode.click()
  await choices.getByRole('button', { name: /^Plan/ }).click()
  await expect(access).toHaveText('请求批准')
  await expect(mode).toHaveText('Plan')
  await draft.getByLabel('添加附件').click()
  const menu = page.locator('.pt-add-menu')
  for (const name of ['引用文件', '绘图', '目标', 'Documents', 'PDF', '审查'])
    await expect(menu.getByText(name, { exact: true })).toBeVisible()
  const popup = (await menu.boundingBox())!,
    editor = (await draft.locator('.thread-editor').boundingBox())!
  expect(Math.abs(popup.width - editor.width)).toBeLessThan(1)
  expect(editor.y - popup.height - popup.y).toBeCloseTo(5, 0)
  // The old upload action used to overlap the greeting. Only hide it
  // when the remaining actions actually cover the heading.
  const heading = draft.locator('.draft-greeting h2')
  const bounds = await heading.boundingBox()
  expect(bounds!.y + bounds!.height + 6).toBeLessThan(popup.y)
  await expect(heading).toBeVisible()
  await shot(page, 'draft-menu')
  await page.setViewportSize({ width: 1040, height: 620 })
  await expect(draft.locator('.draft-greeting')).toBeHidden()
  await page.setViewportSize({ width: 1280, height: 824 })
  await expect(heading).toBeVisible()
  await menu.getByText('目标', { exact: true }).click()
  await menu.locator('textarea').fill('复查项目中的所有图标')
  await menu.getByRole('button', { name: '保存' }).click()
  await expect(draft.locator('.thread-goal')).toContainText('复查项目中的所有图标')
  await expect(draft.locator('.draft-greeting')).toBeVisible()
  await field(page).fill('先看看现有的图标')
  expect(await calls(page)).toEqual([])
  await page.evaluate(() => (window as any).panetideFlush())
  await page.reload()
  await expect(field(page)).toHaveValue('先看看现有的图标')
  await expect(draft.locator('.thread-goal')).toContainText('复查项目中的所有图标')
  await draft.getByLabel('添加附件').click()
  await menu.getByText('目标', { exact: true }).click()
  await expect(menu.getByText(/暂停|继续/)).toHaveCount(0)
  await page.keyboard.press('Escape')
  expect(await calls(page)).toEqual([])
  await field(page).press('Enter')
  await expect
    .poll(() => page.evaluate(() => (window as any).inputs?.filter((m: any) => m.op === 'send')))
    .toEqual([
      expect.objectContaining({
        mode: 'plan',
        access: 'workspace',
        objective: '复查项目中的所有图标',
        text: '先看看现有的图标',
      }),
    ])
})
test('Codex draft never invents goals, retries stale metadata without starting a chat', async ({
  page,
}) => {
  await page.addInitScript(() => Object.assign(window, { menuError: true, noGoals: true }))
  await connect(page)
  await open(page)
  const draft = page.locator('.new-chat')
  await expect(draft.getByText('读取模型与配置')).toBeVisible()
  await page.evaluate(() => {
    ;(window as any).menuError = false
  })
  await draft.getByText('读取模型与配置').click()
  await expect(draft.locator('.permission-button')).toBeEnabled()
  await draft.getByLabel('添加附件').click()
  const menu = page.locator('.pt-add-menu')
  await expect(menu.getByText('绘图')).toBeVisible()
  await expect(menu.getByText(/目标|插件|技能/)).toHaveCount(0)
  expect(await calls(page)).toEqual([])
})

test('draft skills stay in the selected workspace and lookup is reused without a chat', async ({
  page,
}) => {
  await page.addInitScript(() => {
    const w = window as any
    w.menuSkills = {
      default: [{ name: 'general', label: '默认技能' }],
      p0: [{ name: 'design', label: '设计检查' }],
      p2: [{ name: 'science', label: '研究检查' }],
    }
  })
  await connect(page)
  const menu = page.locator('.pt-add-menu')
  const inspect = async (name: string, want: string) => {
    await page.getByRole('button', { name, exact: true }).hover()
    await page.getByLabel('新建对话 ' + name, { exact: true }).click()
    await page.locator('.pane.active .pt-add-trigger').click()
    await expect(menu.getByText(want, { exact: true })).toBeVisible()
    await expect(menu.locator('button').filter({ hasText: /默认技能|设计检查|研究检查/ })).toHaveCount(1)
    await page.keyboard.press('Escape')
  }
  await inspect('PaneTide设计', '设计检查')
  await inspect('文档站点', '研究检查')
  await inspect('PaneTide设计', '设计检查')
  expect(await page.evaluate(() => (window as any).menuReads)).toEqual(['default', 'p0', 'p2'])
  expect(await calls(page)).toEqual([])
})

for (const [kind, model] of [
  ['Codex', 'GPT-6.3 Astra'],
  ['Qoder CN', 'Auto'],
  ['Antigravity', 'Helium'],
]) {
  test(
    kind + ' keeps one editor, caret and selected controls across a slow first turn',
    async ({ page }) => {
      await connect(page)
      if (kind === 'Codex') await open(page)
      else {
        await page.evaluate((name) => {
          const c = JSON.parse(sessionStorage.mockConnection)
          c.profile.instances = { [name.replace(' CN', '') + ':/tools/engine']: 'q' }
          sessionStorage.mockConnection = JSON.stringify(c)
        }, kind)
        await page.addInitScript(
          ([name, label]) => {
            const w = window as any
            const field = (field: string, ...values: string[]) => ({
              field,
              key: 'option:' + field,
              value: values[0],
              choices: values.map((value) => ({ value, label: value })),
            })
            w.liveFields = [
              field(name === 'Qoder CN' ? 'permission' : 'mode', 'default', 'plan'),
              field('model', label, 'Large'),
            ]
            w.menus = {
              q: { caps: { images: true }, controls: { fields: w.liveFields, saving: false } },
            }
          },
          [kind, model],
        )
        await page.reload()
        await page.getByLabel('选择 Agent 新建对话').click()
        await page.locator('.agent-options [role=group]').getByText(kind).first().click()
      }
      const bar = page.locator('.pane.active .pt-toolbar')
      await expect(bar.locator('.model-trigger')).toContainText(model)
      const input = field(page)
      await input.fill('请检查 README 的标题')
      await input.evaluate((el) => {
        const w = window as any
        w.initialEditor = el
        w.createBarrier = new Promise((r) => (w.resumeCreate = r))
        w.attachBarrier = new Promise((r) => (w.resumeAttach = r))
      })
      await input.press('Enter')
      await expect(page.locator('.pt-starting')).toContainText('正在启动 ' + kind)
      await expect(page.getByLabel('停止', { exact: true })).toBeEnabled()
      await expect(page.locator('.pt-pending')).toHaveCount(1)
      await expect(page.getByText('正在连接 ' + kind, { exact: true })).toHaveCount(0)
      await expect(input).toBeFocused()
      await expect(bar.locator('.model-trigger')).toContainText(model)
      await input.fill('下一条草稿')
      await input.press('ArrowLeft')
      await page.evaluate(() => (window as any).resumeCreate())
      await expect(page.locator('.new-chat')).toHaveCount(0)
      await expect(bar.locator('.model-trigger')).toContainText(model)
      await expect(page.locator('.pt-starting')).toContainText('正在启动 ' + kind)
      await expect(input).toHaveValue('下一条草稿')
      await expect(bar.getByLabel('添加附件')).toHaveCount(1)
      await shot(page, 'startup-' + kind)
      await page.evaluate(() => (window as any).resumeAttach())
      await expect(page.locator('.thread-approval')).toHaveCount(1)
      await expect(input).toHaveValue('下一条草稿')
      expect(
        await input.evaluate((e: HTMLTextAreaElement) => [
          e === (window as any).initialEditor,
          e.selectionStart,
        ]),
      ).toEqual([true, 4])
      await expect(page.locator('.thread-question')).toHaveText(['请检查 README 的标题'])
      expect(
        await page.evaluate(() =>
          (window as any).inputs.filter((i: any) => i.op === 'send').map((i: any) => i.text),
        ),
      ).toEqual(['请检查 README 的标题'])
      await input.press('Meta+z')
      await expect(input).toHaveValue('')
      await input.press('Meta+Shift+z')
      await expect(input).toHaveValue('下一条草稿')
    },
  )
}
test('cancel a slow registration without sending the reserved first letter', async ({ page }) => {
  await connect(page)
  await open(page)
  await page.evaluate(() => {
    const w = window as any
    w.createBarrier = new Promise((r) => (w.resumeCreate = r))
  })
  await field(page).fill('请不要发送')
  const original = await field(page).elementHandle()
  await field(page).press('Enter')
  await expect.poll(() => calls(page)).toContain('update_profile')
  await page.locator('.thread-send[aria-label=停止]').click()
  await expect(field(page)).toHaveValue('请不要发送')
  await page.evaluate(() => (window as any).resumeCreate())
  await expect(page.locator('.new-chat')).toHaveCount(0)
  await expect(page.locator('.thread-send[aria-label=发送]')).toBeEnabled()
  await expect(page.getByText('正在连接 Codex', { exact: true })).toHaveCount(0)
  expect(await original?.evaluate((e) => e.isConnected)).toBeTruthy()
  expect((await calls(page)).includes('attach')).toBe(false)
  await field(page).press('Enter')
  await expect(page.locator('.thread-question')).toHaveText(['请不要发送'])
  expect((await calls(page)).filter((cmd: string) => cmd === 'update_profile')).toHaveLength(1)
  expect((await calls(page)).filter((cmd: string) => cmd === 'attach')).toHaveLength(1)
})
test('stop while attaching keeps the first and next messages independent until explicit retry', async ({
  page,
}) => {
  await connect(page)
  await open(page)
  await page.evaluate(() => {
    const w = window as any
    w.attachBarrier = new Promise((r) => (w.resumeAttach = r))
  })
  await field(page).fill('保留第一条')
  await field(page).press('Enter')
  await expect.poll(() => calls(page)).toContain('attach')
  await field(page).fill('随后再发')
  await field(page).press('Enter')
  await page.getByLabel('停止', { exact: true }).click()
  await expect(page.locator('.pt-starting,.pt-pending')).toHaveCount(0)
  await expect(page.getByText('正在连接 Codex', { exact: true })).toHaveCount(0)
  await expect(field(page)).toHaveValue('保留第一条')
  await expect(page.locator('.pt-letter[data-state=paused]')).toContainText('随后再发')
  await page.evaluate(() => (window as any).resumeAttach())
  await expect.poll(() => page.evaluate(() => (window as any).stats.detach)).toBeGreaterThan(0)
  expect(
    await page.evaluate(() => ((window as any).inputs || []).filter((i: any) => i.op === 'send')),
  ).toEqual([])
  await field(page).press('Enter')
  await expect(page.locator('.thread-question')).toHaveText(['保留第一条'])
  await expect(page.locator('.pt-letter[data-state=paused]')).toContainText('随后再发')
  expect((await calls(page)).filter((cmd: string) => cmd === 'update_profile')).toHaveLength(1)
})
test('cancel an upload and retry before its late response without losing the new preview', async ({
  page,
}) => {
  await connect(page)
  await open(page)
  await page.evaluate(() => {
    const w = window as any
    w.uploadBarrier = new Promise((r) => (w.releaseUpload = r))
  })
  await field(page).fill('带附件的第一条')
  await page.locator('.new-chat input[type=file]').setInputFiles(image)
  await field(page).press('Enter')
  await expect.poll(() => calls(page)).toContain('upload_attachment')
  await page.getByLabel('停止', { exact: true }).click()
  await expect(field(page)).toHaveValue('带附件的第一条')
  await expect(page.getByLabel('移除 example.png')).toBeVisible()
  await field(page).fill('只发送修改稿')
  await field(page).press('Enter')
  await expect(page.locator('.pt-pending')).toContainText('只发送修改稿')
  await page.evaluate(() => {
    const w = window as any
    w.uploadBarrier = new Promise((r) => (w.releaseRetry = r))
    w.releaseUpload()
  })
  await expect
    .poll(async () => (await calls(page)).filter((cmd: string) => cmd === 'upload_attachment').length)
    .toBe(2)
  await expect(page.locator('.pt-pending')).toContainText('只发送修改稿')
  await expect(page.locator('.pt-pending img')).toHaveCount(1)
  await expect(page.locator('.thread-log .pt-work')).toContainText('正在上传')
  await field(page).fill('再写一条')
  await page.evaluate(() => (window as any).releaseRetry())
  await expect(page.locator('.thread-question')).toHaveText(['只发送修改稿'])
  await expect(field(page)).toHaveValue('再写一条')
  expect(
    await page.evaluate(() => (window as any).inputs.filter((i: any) => i.op === 'send')),
  ).toMatchObject([{ text: '只发送修改稿', files: [{ image: true }] }])
})
test('restart during first attach keeps files, pauses the first message and never replays it', async ({
  page,
}) => {
  await connect(page)
  await open(page)
  await page.evaluate(() => {
    ;(window as any).attachBarrier = new Promise(() => {})
  })
  await field(page).fill('首条仍未提交')
  await page.locator('.new-chat input[type=file]').setInputFiles(image)
  await field(page).press('Enter')
  await expect.poll(() => calls(page)).toContain('attach')
  await field(page).fill('第二条留在编辑器')
  await page.evaluate(async () => {
    const w = window as any
    if (!(await w.panetideFlush())) throw Error('failed to flush draft')
    const c = JSON.parse(sessionStorage.mockConnection)
    c.profile.chats.push(...w.created)
    sessionStorage.mockConnection = JSON.stringify(c)
  })
  await page.reload()
  await expect(field(page)).toHaveValue('第二条留在编辑器')
  await expect(page.locator('.pt-letter[data-state=paused]')).toContainText('首条仍未提交')
  await expect(page.locator('.pt-letter-files')).toBeEnabled()
  await expect(page.getByRole('button', { name: '继续发送' })).toBeEnabled()
  expect(await calls(page)).not.toContain('upload_attachment')
  expect(
    await page.evaluate(() => ((window as any).inputs || []).filter((msg: any) => msg.op === 'send')),
  ).toEqual([])
  await shot(page, 'paused-first')
  await page.getByRole('button', { name: '继续发送' }).click()
  await expect(page.locator('.thread-approval')).toHaveCount(1)
  await expect(field(page)).toHaveValue('第二条留在编辑器')
  expect(
    await page.evaluate(() => (window as any).inputs.filter((msg: any) => msg.op === 'send')),
  ).toMatchObject([{ text: '首条仍未提交', files: [{ image: true }] }])
})
test('a failed handshake preserves the next draft and only retries on explicit action', async ({
  page,
}) => {
  await connect(page)
  await open(page)
  await page.evaluate(() => {
    const w = window as any
    w.refuseLaunch = 76
    w.attachBarrier = new Promise((r) => (w.resumeAttach = r))
  })
  await field(page).fill('原消息')
  await field(page).press('Enter')
  await expect(page.locator('.pt-starting')).toBeVisible()
  await field(page).fill('草稿二')
  await page.evaluate(() => (window as any).resumeAttach())
  await expect(page.locator('.pt-letter')).toContainText('原消息')
  await expect(field(page)).toHaveValue('草稿二')
  await page.evaluate(() => {
    ;(window as any).refuseLaunch = 0
  })
  await page.locator('.thread-state').getByText('重新连接').click()
  await page.getByRole('button', { name: '继续发送' }).click()
  await expect(page.locator('.thread-question')).toHaveText(['原消息'])
  await expect(field(page)).toHaveValue('草稿二')
})

test('text submitted while starting steers exactly the first supported turn', async ({ page }) => {
  await connect(page)
  await open(page)
  await page.evaluate(() => {
    const w = window as any
    w.attachBarrier = new Promise((r) => (w.resumeAttach = r))
    w.onInput = (msg: any, emit: (event: any) => void) => {
      if (msg.op !== 'send') return false
      emit({ type: 'working', turnId: 'turn-a' })
      emit({ type: 'item', kind: 'userMessage', id: msg.requestId, text: msg.text })
      emit({ type: 'accepted', requestId: msg.requestId, turnId: 'turn-a' })
      return true
    }
  })
  await field(page).fill('原消息')
  await field(page).press('Enter')
  await expect(page.locator('.new-chat')).toHaveCount(0)
  await field(page).fill('追加引导')
  await field(page).press('Enter')
  await expect(page.locator('.pt-letter')).toContainText('追加引导')
  await page.evaluate(() => (window as any).resumeAttach())
  await expect(page.locator('.thread-question')).toHaveText(['原消息', '追加引导'])
  expect(
    await page.evaluate(() => (window as any).inputs.filter((i: any) => i.op === 'send')),
  ).toMatchObject([{ text: '原消息' }, { text: '追加引导', steer: true, expectedTurnId: 'turn-a' }])
})

test('a paired personal host rechecks the owner before transfer and never retries the draft on its own', async ({
  page,
}) => {
  await personal(page)
  await page.evaluate(() => {
    const w = window as any
    w.refuseLaunch = 72
    w.lease = (input: any) => {
      if (!input.generation) return { state: 'idle', generation: 'first' }
      w.claimed = input.generation
      if (!w.wasBusy) {
        w.wasBusy = true
        return { state: 'busy', generation: 'first' }
      }
      w.refuseLaunch = undefined
      return { state: 'released', generation: 'first' }
    }
  })
  await field(page).fill('先保留本机的草稿')
  await field(page).press('Enter')
  await expect(page.getByRole('button', { name: '接管' })).toHaveCount(0)
  await expect(field(page)).toHaveValue('先保留本机的草稿')
  await expect(page.locator('.thread-send')).toBeEnabled()
  expect(await page.evaluate(() => (window as any).claimed)).toBeUndefined()
  await field(page).press('Enter')
  await expect.poll(() => page.evaluate(() => (window as any).claimed)).toBe('first')
  await expect(page.getByText('正在另一台设备上运行')).toBeVisible()
  await expect.poll(() => page.evaluate(() => (window as any).stats.attach), { timeout: 8500 }).toBe(2)
  await expect
    .poll(() =>
      page.evaluate(() =>
        (window as any).inputs.filter((m: any) => m.op === 'send').map((m: any) => m.text),
      ),
    )
    .toEqual(['先保留本机的草稿'])
})
