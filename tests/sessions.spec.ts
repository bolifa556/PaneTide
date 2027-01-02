import { test, expect, type Page } from '@playwright/test'
import { leaveSettings, mockIpc, startChat } from './ipc'
const field = (page: Page) => page.locator('.pane.active .thread-main textarea').last()
async function photo(page: Page, name: string, selector?: string) {
  if (!process.env.PT_REVIEW) return
  await page.mouse.move(16, 19)
  await page.waitForTimeout(260)
  await (selector ? page.locator(selector) : page).screenshot({
    path: process.env.PT_REVIEW + '/' + name + '.png',
  })
}
async function enter(page: Page) {
  await mockIpc(page)
  await page.goto('/')
  await page.locator('.welcome-add').click()
  await page.locator('.quick-host:enabled').first().click()
  await leaveSettings(page)
  await expect(page.locator('.app')).toBeVisible()
}
const appearance = async (page: Page, title: string) => {
  await page.getByRole('button', { name: '外观设置', exact: true }).first().click()
  await page.getByText(title, { exact: true }).first().click()
  await page.keyboard.press('Escape')
}
test('an empty restore stays in the transcript and never replaces the editor', async ({ page }) => {
  await page.addInitScript(() => {
    ;(window as any).structuredHistory = 'codex'
  })
  await enter(page)
  await page.evaluate(() => {
    const w = window as any
    w.attachBarrier = new Promise<void>((done) => {
      w.continueAttach = done
    })
  })
  await page.locator('[data-chat="chat0"]').first().click()
  const main = page.locator('.pane.active .thread-main')
  await expect(main.locator('.pt-restoring')).toHaveText('正在恢复对话')
  await expect(main.locator('.pt-restoring .lucide-history')).toHaveCount(1)
  await expect(main.locator('.opening')).toHaveCount(0)
  await field(page).fill('恢复过程中输入')
  const editor = await field(page).elementHandle()
  await photo(page, 'restore-empty')
  await page.evaluate(() => (window as any).continueAttach())
  await expect(main.locator('.pt-restoring')).toHaveCount(0)
  await expect(field(page)).toHaveValue('恢复过程中输入')
  expect(await editor!.evaluate((el) => el.isConnected)).toBeTruthy()
})
test('retained chat, per-channel recovery, explicit disconnect and resume', async ({ page }) => {
  await enter(page)
  await page.locator('.nav-actions>button').first().click()
  await startChat(page)
  await page.evaluate(() => {
    const w = window as any
    w.emitChat({ type: 'item', id: 'u', kind: 'userMessage', text: '看一下当前工作区' })
    w.emitChat({ type: 'item', id: 'v', kind: 'agentMessage', text: '工作区已就绪。' })
  })
  await field(page).fill('保留这段草稿')
  const connection = await page.evaluate(() => (window as any).lastChatChannel)
  const id = await page.locator('.pane.active').getAttribute('data-id')
  await page.locator('[data-chat="chat1"]').first().click()
  await page
    .locator('[data-chat="' + id + '"]')
    .first()
    .click()
  await expect(field(page)).toHaveValue('保留这段草稿')
  await appearance(page, '浅色')
  await page.evaluate(() => {
    const w = window as any
    w.emitPane('panetide-park', 1)
    w.emitPane('panetide-wake', { generation: 2 })
  })
  const update = async (attempt: number, channel = connection) =>
    page.evaluate(
      ({ attempt, channel }) => {
        const w = window as any
        w.emitPane('panetide-transport', { channels: [channel], attempt })
      },
      { attempt, channel },
    )
  await update(1, 'another')
  await expect(page.getByText(/正在重新连接/)).toHaveCount(0)
  await page.evaluate(() =>
    (window as any).emitChat({
      type: 'approval',
      id: 'check-connection',
      text: 'pwd',
      choices: [
        { allow: true, index: 0, primary: true, label: '允许一次' },
        { allow: false, index: 1, label: '拒绝一次' },
      ],
    }),
  )
  const decision = page.locator('.thread-approval .pt-decisions button')
  await expect(decision).toHaveCount(2)
  await update(2)
  await expect(decision.first()).toBeDisabled()
  await expect(decision.last()).toBeDisabled()
  await expect(page.getByText('正在重新连接… 2/3')).toBeVisible()
  await expect(page.locator('.thread-send').last()).toBeDisabled()
  await field(page).fill('恢复中也可以编辑草稿')
  await photo(page, 'reconnecting')
  await update(4)
  await page.getByRole('button', { name: '详细信息', exact: true }).click()
  await expect(page.getByLabel('复制诊断信息')).toBeVisible()
  await photo(page, 'transport-details')
  await page.locator('.pt-notice').getByText('重新连接', { exact: true }).click()
  expect(await page.evaluate(() => (window as any).resumeTransport)).toBe(connection)
  await update(0)
  await expect(decision.first()).toBeEnabled()
  await expect(decision.last()).toBeEnabled()
  await page.evaluate(() => (window as any).emitChat({ type: 'resolved', id: 'check-connection' }))
  await expect(field(page)).toHaveValue('恢复中也可以编辑草稿')
  await expect(page.locator('.thread-send').last()).toBeEnabled()
  expect(await page.evaluate(() => (window as any).lastChatChannel)).toBe(connection)
  await page.locator('.pane.active').getByLabel('对话操作').click()
  await page.getByRole('menuitem', { name: '断开连接' }).click()
  await page.locator('.dialog').getByRole('button', { name: '断开连接' }).click()
  await expect(page.getByText('已关闭连接', { exact: true })).toBeVisible()
  await expect(page.getByText('工作区已就绪。')).toBeVisible()
  await photo(page, 'closed-chat')
  await page.locator('.pt-notice').getByText('重新连接').click()
  await expect.poll(() => page.evaluate(() => (window as any).lastChatChannel)).not.toBe(connection)
  await expect(field(page)).toHaveValue('恢复中也可以编辑草稿')
})
test('late model controls keep restored messages, manual retry uses the existing conversation', async ({
  page,
}) => {
  await page.addInitScript(() => {
    const w = window as any
    w.structuredHistory = 'antigravity'
    w.testName = '检查模型列表'
    w.agents = [
      { kind: 'antigravity', name: 'Antigravity', version: '1.6.6', path: '/tools/agy', problem: '' },
    ]
    w.transcript = [
      { type: 'item', id: 'u', kind: 'userMessage', text: '继续上次的整理' },
      { type: 'item', id: 'v', kind: 'agentMessage', text: '整理后的文件在项目目录里。' },
    ]
    w.modelWait = 'unavailable'
    w.liveFields = [
      { field: 'mode', value: 'default', choices: [{ value: 'default', label: 'Default' }] },
    ]
    w.onInput = (msg: any, emit: any) => {
      if (msg.op === 'send') {
        w.wakeSends = (w.wakeSends || 0) + 1
        emit({ type: 'accepted', requestId: msg.requestId })
        return true
      }
      if (msg.op !== 'retryModels') return false
      emit({
        type: 'controls',
        fields: [
          ...w.liveFields,
          { field: 'model', value: 'one', choices: [{ value: 'one', label: 'Gemini' }] },
        ],
      })
      emit({ type: 'loaded', capabilities: { nativeDelete: true } })
      return true
    }
  })
  await enter(page)
  const row = page.locator('[data-chat="chat0"]').first()
  await row.click()
  await expect(page.getByText('整理后的文件在项目目录里。')).toBeVisible()
  await field(page).fill('继续输入')
  await expect(page.getByText('暂时无法获取模型列表')).toHaveCount(0)
  await expect(page.locator('.thread-send')).toBeEnabled()
  await page.locator('.thread-send').click()
  await expect.poll(() => page.evaluate(() => (window as any).wakeSends)).toBe(1)
  await expect(field(page)).toHaveValue('')
  expect(await page.evaluate(() => (window as any).stats.attach)).toBe(1)
  await row.click({ button: 'right' })
  await page.getByRole('menuitem', { name: '删除', exact: true }).click()
  await expect(row).toHaveCount(0)
  await expect.poll(() => page.evaluate(() => (window as any).deleted?.native)).toBe(true)
})
test('only the affected chat shows the original agent error when details are opened', async ({
  page,
}) => {
  await enter(page)
  await page.locator('.nav-actions>button').first().click()
  await startChat(page)
  await page.evaluate(() => {
    const w = window as any
    w.emitChat({ type: 'working', turnId: 'failed' })
    w.emitChat({
      type: 'startupFailure',
      op: 'session/load',
      rpcCode: -32000,
      message: 'Unable to load session in /workspace/example',
    })
    w.exitChat(81)
  })
  await expect(page.getByText(/无法恢复原对话/)).toBeVisible()
  await expect(page.getByText('Unable to load session in /workspace/example')).toHaveCount(0)
  await page.getByRole('button', { name: '详细信息' }).click()
  await expect(page.locator('.pt-session-detail')).toContainText('读取原对话')
  await expect(page.locator('.pt-session-detail')).toContainText('-32000')
  await expect(page.locator('.pt-session-detail code')).toHaveText(
    'Unable to load session in /workspace/example',
  )
  await expect(page.locator('body')).not.toContainText('联系管理员')
  await photo(page, 'agent-error')
  await page.setViewportSize({ width: 747, height: 570 })
  await appearance(page, '深色')
  await page.locator('.thread-main').evaluate((el) => {
    const root = el.closest('.pane') as HTMLElement
    root.style.width = '276px'
  })
  await page.getByRole('button', { name: '详细信息' }).click()
  const info = page.locator('.pt-session-detail')
  await expect(info).toBeVisible()
  expect(await info.evaluate((el) => el.scrollWidth - el.clientWidth)).toBeLessThanOrEqual(1)
  await photo(page, 'agent-error-narrow', '.pane.active')
})
test('theme-aware effort particles follow speed, orbit and reduced motion', async ({ page }) => {
  await enter(page)
  await page.locator('.nav-actions>button').first().click()
  for (const theme of ['浅色', '深色', '晨雾', '星云', '潮汐']) {
    await appearance(page, theme)
    await page.locator('.new-chat .model-trigger').click()
    const card = page.locator('.model-flyout'),
      canvas = card.locator('canvas')
    await expect(canvas).toBeVisible()
    if (theme === '浅色') {
      await expect(canvas).toHaveAttribute('data-speed', 'standard')
      const before = await canvas.evaluate((c: HTMLCanvasElement) => c.toDataURL())
      await expect.poll(() => canvas.evaluate((c: HTMLCanvasElement) => c.toDataURL())).not.toBe(before)
      await card.getByRole('button', { name: '快速模式' }).click()
      await expect(canvas).toHaveAttribute('data-speed', 'fast')
      await expect(card).not.toContainText(/UltraFast/i)
    }
    const orbit = card.locator('.persistent')
    await expect(canvas).toHaveAttribute('data-orbit', 'false')
    await photo(page, 'effort-' + theme, '.model-flyout')
    await orbit.click()
    await expect(canvas).toHaveAttribute('data-orbit', 'true')
    await expect(card.locator('.effort-handle')).toHaveCount(0)
    await expect(card.locator('.model-strength')).toHaveText('Persistent')
    await expect(card.locator('.effort-track i').first()).toHaveCSS('opacity', '0')
    await photo(page, 'persistent-' + theme, '.model-flyout')
    if (theme === '浅色') {
      await page.keyboard.press('Escape')
      await expect(canvas).toHaveCount(0)
      await page.locator('.new-chat .model-trigger').click()
      await expect(orbit).toHaveAttribute('aria-pressed', 'true')
      await expect(canvas).toHaveAttribute('data-orbit', 'true')
    }
    if (theme === '潮汐') {
      await page.emulateMedia({ reducedMotion: 'reduce' })
      await expect(canvas).toBeHidden()
      await expect(card.locator('.effort-handle')).toHaveCount(0)
    }
    await expect
      .poll(() =>
        card.evaluate((el) => {
          const fill = el.querySelector('.effort-track>div')!
          const style = getComputedStyle(fill, '::before')
          const end = fill.getBoundingClientRect().right
          const knob = el.querySelector('.persistent')!.getBoundingClientRect()
          return (
            style.opacity === '1' &&
            style.backgroundImage.includes('radial-gradient') &&
            Math.abs(knob.left + knob.width / 2 - end) < 1
          )
        }),
      )
      .toBe(true)
    await orbit.click()
    await expect(card.locator('.model-strength')).toHaveText('中')
    await page.keyboard.press('Escape')
    await expect(canvas).toHaveCount(0)
  }
})
test('cold start shows only the local preview and draft offline, then prefers native replay', async ({
  page,
}) => {
  await page.addInitScript(() => {
    const w = window as any
    w.structuredHistory = 'codex'
    w.testName = '项目进展'
    w.transcript = [
      { type: 'item', id: 'u', kind: 'userMessage', text: '检查项目进展' },
      { type: 'item', id: 'v', kind: 'agentMessage', text: '已完成第一步。' },
    ]
    if (sessionStorage.getItem('offlinePreview')) {
      w.restoreError = '需要验证身份'
      w.attachBarrier = new Promise<void>((ok) => {
        w.continueAttach = ok
      })
      w.transcript[1].text = '已完成第二步。'
    }
  })
  await enter(page)
  await page.locator('[data-chat="chat0"]').first().click()
  const log = page.locator('.thread-main .thread-log')
  await expect(log).toContainText('已完成第一步。')
  await field(page).fill('继续下一步')
  const readKeys = () =>
    page.evaluate(async () => {
      const request = indexedDB.open('panetide-drafts')
      return new Promise<string[]>((resolve, reject) => {
        request.onerror = reject
        request.onsuccess = () => {
          const names = request.result.transaction('pending').objectStore('pending').getAllKeys()
          names.onsuccess = () => {
            request.result.close()
            resolve(names.result.map(String))
          }
        }
      })
    })
  await expect
    .poll(readKeys)
    .toEqual(
      expect.arrayContaining([
        expect.stringMatching(/^recent.*chat0/),
        expect.stringMatching(/chat0.*outbox$/),
      ]),
    )
  await page.evaluate(() => sessionStorage.setItem('offlinePreview', '1'))
  await page.reload()
  await expect(log).toContainText('已完成第一步。')
  await expect(field(page)).toHaveValue('继续下一步')
  await expect(page.locator('.thread-send')).toBeEnabled()
  expect(await page.evaluate(() => (window as any).stats.attach)).toBe(0)
  await photo(page, 'history-offline')
  await page.evaluate(() => {
    ;(window as any).restoreError = undefined
  })
  await expect(page.locator('.thread-log .pt-notice')).toHaveCount(0)
  await page.locator('.pane.active').getByLabel('对话操作').click()
  await page.getByRole('menuitem', { name: '重新连接' }).click()
  await expect.poll(() => page.evaluate(() => (window as any).stats.attach)).toBe(1)
  await expect(log.locator('.pt-restoring')).toHaveCount(0)
  await expect(page.locator('.thread-main')).not.toContainText(
    /本机近期记录|正在连接设备|正在恢复 Codex/,
  )
  await expect(log).toContainText('已完成第一步。')
  await photo(page, 'history-loading')
  await page.evaluate(() => (window as any).continueAttach())
  await expect(log).toContainText('已完成第二步。')
  await expect(log.locator('.pt-restoring')).toHaveCount(0)
  await expect(log).not.toContainText('已完成第一步。')
  await expect(field(page)).toHaveValue('继续下一步')
  await expect(page.locator('.thread-send')).toBeEnabled()
  await page.locator('[data-chat="chat0"]').first().click({ button: 'right' })
  await page.getByRole('menuitem', { name: '删除', exact: true }).click()
  await expect(page.locator('[data-chat="chat0"]')).toHaveCount(0)
  await expect(page.locator('.dialog')).toHaveCount(0)
  await expect.poll(readKeys).not.toContainEqual(expect.stringContaining('chat0'))
})

test('retention trims the view, preserves the transport through three hours and wakes the original chat after 72 idle hours', async ({
  page,
}) => {
  await enter(page)
  await page.locator('.nav-actions>button').first().click()
  await startChat(page)
  const chat = await page.locator('.pane.active').getAttribute('data-id')
  const id = page.locator('[data-chat="' + chat + '"]').first()
  await page.evaluate(() => {
    const w = window as any
    const initial = Date.now()
    w.ageSession = (ms: number) => {
      Date.now = () => initial + ms
      window.dispatchEvent(new Event('focus'))
    }
    w.emitChat({ type: 'item', kind: 'userMessage', id: 'ask', text: '保留原来的内容' })
    w.emitChat({
      type: 'item',
      kind: 'agentMessage',
      id: 'reply',
      text: '切换后能看到的回答。'.repeat(120),
    })
    w.originalStats = { ...w.stats }
  })
  await field(page).fill('未发送的草稿')
  const nav = page.locator('[data-chat="chat1"]').first()
  const hidden = page.locator('.retained-terminal[data-id="' + chat + '"]')
  const getStats = () =>
    page.evaluate(() => {
      const w = window as any
      return [w.stats.attach - w.originalStats.attach, w.stats.detach - w.originalStats.detach]
    })
  const age = (time: number) => page.evaluate((t) => (window as any).ageSession(t), time)
  await nav.click()
  await expect(hidden).toBeHidden()
  const baseline = await getStats()
  const hour = 3600000
  await age(3 * hour - 1000)
  await expect(hidden.locator('.thread-main textarea')).toHaveCount(1)
  await age(3 * hour + 1000)
  await expect(hidden.locator('.thread-main textarea')).toHaveCount(0)
  await age(4 * hour)
  expect(await getStats()).toEqual(baseline)
  await id.click()
  await expect(field(page)).toHaveValue('未发送的草稿')
  await expect(page.locator('.thread-main:visible .thread-log')).toContainText('切换后能看到的回答')
  expect(await getStats()).toEqual(baseline)
  await nav.click()
  await expect(hidden).toBeHidden()
  await age(75 * hour)
  expect(await getStats()).toEqual(baseline)
  await age(77 * hour)
  await expect.poll(getStats).toEqual([baseline[0], baseline[1] + 1])
  await id.click()
  await expect(field(page)).toHaveValue('未发送的草稿')
  await expect.poll(getStats).toEqual([baseline[0] + 1, baseline[1] + 1])
  await expect(page.getByText('已关闭连接', { exact: true })).toHaveCount(0)
})

test('search groups matching messages, jumps and preserves device filters', async ({ page }) => {
  await page.addInitScript(() => {
    const w = window as any
    w.structuredHistory = 'codex'
    w.testName = '跨设备工作区'
    w.transcript = [
      { type: 'item', id: 'a', turnId: 't', kind: 'userMessage', text: '工作区在哪里？' },
      { type: 'item', id: 'b', turnId: 't', kind: 'agentMessage', text: '当前工作区在服务器。' },
      { type: 'item', id: 'end', turnId: 't', kind: 'turnEnd', status: 'completed' },
    ]
  })
  await enter(page)
  await page.locator('[data-chat="chat0"]').first().click()
  await expect(page.locator('.thread-log')).toContainText('当前工作区')
  await expect(page.locator('.pane-bar .agent-stamp')).toHaveCount(1)
  await page.locator('.pane-bar .agent-stamp').hover()
  await expect(page.locator('.agent-detail')).toBeVisible()
  if (process.env.PT_REVIEW) await page.screenshot({ path: process.env.PT_REVIEW + '/header-peek.png' })
  await page.getByLabel('搜索聊天', { exact: true }).click()
  const device = page.getByLabel('筛选设备')
  await device.selectOption({ label: 'devbox' })
  await page.locator('.dialog.search input').fill('工作区')
  await page.getByRole('button', { name: '2 处匹配' }).click()
  await expect(page.locator('.hit-lines mark')).toHaveCount(2)
  await photo(page, 'search', '.dialog')
  await page.locator('.hit-title').first().hover()
  await expect(page.locator('.search-tip')).toBeVisible()
  await expect(page.locator('.search-tip')).toContainText('工作区在哪里')
  const level = async (css: string) =>
    page
      .locator(css)
      .first()
      .evaluate((e) => Number(getComputedStyle(e).zIndex))
  expect(await level('.search-tip')).toBeGreaterThan(await level('.dialog.search'))
  if (process.env.PT_REVIEW) await page.screenshot({ path: process.env.PT_REVIEW + '/search-tip.png' })
  await page.locator('.hit-lines button').last().click()
  await expect(page.locator('[data-message="b"]')).toHaveAttribute('data-found', 'true')
  await page.getByLabel('搜索聊天', { exact: true }).click()
  await expect(page.locator('.hit-lines mark')).toHaveCount(2)
  await expect(device.locator('option:checked')).toHaveText('devbox')
})

test('idle channel exit stays quiet and reconnect sends only once', async ({ page }) => {
  await page.addInitScript(() => {
    const w = window as any
    w.structuredHistory = 'codex'
    w.transcript = [{ type: 'item', id: 'v', kind: 'agentMessage', text: '上次的回复' }]
  })
  await enter(page)
  await page.locator('[data-chat="chat0"]').first().click()
  await expect(page.locator('.thread-log')).toContainText('上次的回复')
  await page.evaluate(() => {
    const w = window as any
    w.exitChat(87)
  })
  await field(page).fill('继续处理')
  await page.waitForTimeout(1050)
  expect(await page.evaluate(() => (window as any).stats.attach)).toBe(1)
  await expect(page.locator('.pt-notice,.pt-work')).toHaveCount(0)
  await field(page).press('Enter')
  await expect
    .poll(() =>
      page.evaluate(
        () =>
          ((window as any).inputs || []).filter((m: any) => m.op === 'send' && m.text === '继续处理')
            .length,
      ),
    )
    .toBe(1)
  expect(await page.evaluate(() => (window as any).stats.attach)).toBe(2)
})
test('offline archive pages, finds and copies older turns without touching the agent', async ({
  page,
}) => {
  await page.addInitScript(() => {
    const w = window as any
    w.structuredHistory = 'codex'
    w.transcript = Array.from({ length: 45 }, (_, n) => [
      { type: 'item', id: 'q' + n, turnId: 't' + n, kind: 'userMessage', text: '消息 ' + n },
      {
        type: 'item',
        id: 'a' + n,
        turnId: 't' + n,
        kind: 'agentMessage',
        text: n === 1 ? '最早决定保留工作区' : '回答 ' + n,
      },
      { type: 'item', id: 'e' + n, turnId: 't' + n, kind: 'turnEnd', status: 'completed' },
    ]).flat()
    if (sessionStorage.offlineLibrary) w.restoreError = '需要验证身份'
    Object.defineProperty(navigator, 'clipboard', {
      configurable: true,
      value: {
        writeText: async (t: string) => {
          w.copied = t
        },
      },
    })
  })
  await enter(page)
  await page.locator('[data-chat="chat0"]').first().click()
  await expect(page.locator('.thread-log')).toContainText('回答 44')
  await expect
    .poll(() =>
      page.evaluate(() => JSON.parse(sessionStorage.getItem('library:chat0:') || '{}').turns?.length),
    )
    .toBe(45)
  await page.evaluate(() => {
    sessionStorage.offlineLibrary = '1'
  })
  await page.reload()
  await expect(page.locator('.thread-log')).toContainText('回答 44')
  await expect(page.getByRole('button', { name: '查看更早的消息' })).toBeEnabled()
  await page.getByLabel('搜索聊天', { exact: true }).click()
  await page.locator('.dialog.search input').fill('最早决定')
  await page.getByRole('button', { name: '1 处匹配' }).first().click()
  await page.locator('.hit-lines button').first().click()
  await expect(page.locator('[data-message="a1"]')).toHaveAttribute('data-found', 'true')
  await page.locator('[data-chat="chat0"]').first().click({ button: 'right' })
  await expect(page.getByRole('menuitem', { name: /复制/ })).toHaveCount(1)
  await page.getByRole('menuitem', { name: '复制对话' }).click()
  await expect.poll(() => page.evaluate(() => (window as any).copied)).toContain('最早决定保留工作区')
  expect(await page.evaluate(() => (window as any).stats.attach)).toBe(0)
})

test('a delayed synchronized journal beats an incomplete Qoder first turn, including a repeated reply', async ({
  page,
}) => {
  await page.addInitScript(() => {
    const w = window as any
    w.structuredHistory = 'qoder'
    w.agents = [
      { kind: 'qoder', name: 'Qoder CN', version: '1.2.9', path: '/bin/qoderclicn', problem: '' },
    ]
    w.transcript = [
      { type: 'delta', id: 'x', kind: 'agentMessage', text: '收到', replayed: true },
      { type: 'delta', id: 'b', kind: 'userMessage', text: '检查右边', replayed: true },
      { type: 'delta', id: 'y', kind: 'agentMessage', text: '收到', replayed: true },
    ]
    w.exchange = async (args: any) => {
      if (args.push) return false
      await new Promise((r) => setTimeout(r, 350))
      const turns = ['检查左边', '检查右边'].map((text, idx) => {
        const turnId = 'original-' + idx
        return {
          id: turnId,
          items: [
            { id: 'u' + idx, turnId, kind: 'userMessage', text },
            { id: 'a' + idx, turnId, kind: 'agentMessage', text: '收到' },
            { id: 'e' + idx, turnId, kind: 'turnEnd', status: 'completed', text: '' },
          ],
        }
      })
      sessionStorage.setItem(
        'library:' + args.chat + ':',
        JSON.stringify({ turns, revision: 1, complete: true }),
      )
      return true
    }
  })
  await enter(page)
  await page.locator('[data-chat=chat0]').first().click()
  const main = page.locator('.pane.active .thread-main')
  await expect(main.locator('.pt-user')).toHaveCount(2)
  await expect(main).toContainText('检查左边')
  await expect(main.locator('.pt-response')).toHaveCount(2)
  await expect(main.locator('.pt-restoring')).toHaveCount(0)
  await expect
    .poll(() =>
      page.evaluate(() =>
        JSON.parse(sessionStorage.getItem('library:chat0:') || '{}').turns?.map((v: any) => v.id),
      ),
    )
    .toEqual(['original-0', 'original-1'])
})

test('a live ACP replay keeps earlier journal pages searchable and copyable', async ({ page }) => {
  await page.addInitScript(() => {
    const w = window as any
    w.structuredHistory = 'qoder'
    w.agents = [
      { kind: 'qoder', name: 'Qoder CN', version: '1.2.9', path: '/bin/qoderclicn', problem: '' },
    ]
    const turns = Array.from({ length: 35 }, (_, n) => ({
      id: 't' + n,
      items: [
        { turnId: 't' + n, id: 'q' + n, kind: 'userMessage', text: '问题 ' + n },
        {
          turnId: 't' + n,
          id: 'a' + n,
          kind: 'agentMessage',
          text: n === 0 ? '首条特殊决定' : '回复 ' + n,
        },
        { turnId: 't' + n, id: 'e' + n, kind: 'turnEnd', status: 'completed', text: '' },
      ],
    }))
    sessionStorage.setItem('library:chat0:', JSON.stringify({ turns, revision: 1, complete: true }))
    w.transcript = turns
      .flatMap((t) =>
        t.items.slice(0, 2).map(({ id, kind, text }) => ({
          type: 'delta',
          id: 'agent-' + id,
          kind,
          text,
          replayed: true,
        })),
      )
      .slice(1)
    Object.defineProperty(navigator, 'clipboard', {
      configurable: true,
      value: {
        writeText: async (t: string) => {
          w.copied = t
        },
      },
    })
  })
  await enter(page)
  await page.locator('[data-chat=chat0]').first().click()
  const main = page.locator('.thread-main')
  await expect(main).toContainText('回复 34')
  await expect(main.locator('.pt-restoring')).toHaveCount(0)
  await expect(main.getByRole('button', { name: '查看更早的消息' })).toBeEnabled()
  await page.getByLabel('搜索聊天', { exact: true }).click()
  await page.locator('.dialog.search input').fill('首条特殊决定')
  await page.getByRole('button', { name: '1 处匹配' }).first().click()
  await page.locator('.hit-lines button').first().click()
  await expect(main.locator('[data-message="a0"]')).toHaveAttribute('data-found', 'true')
  await page.locator('[data-chat=chat0]').first().click({ button: 'right' })
  await page.getByRole('menuitem', { name: '复制对话' }).click()
  await expect.poll(() => page.evaluate(() => (window as any).copied)).toContain('首条特殊决定')
  expect(await page.evaluate(() => (window as any).copied.match(/首条特殊决定/g))).toHaveLength(1)
  expect(
    await page.evaluate(() => ((window as any).inputs || []).filter((e: any) => e.op === 'older')),
  ).toHaveLength(0)
})

test('an offline companion stays readable and supports deferred deletion without opening a terminal', async ({
  page,
}) => {
  await page.addInitScript(() => {
    const w = window as any
    w.structuredHistory = 'codex'
    w.transcript = [{ type: 'item', turnId: 'task', id: 'root', kind: 'userMessage', text: '查看配色' }]
    if (sessionStorage.sideOffline) w.restoreError = '需要验证身份'
    if (sessionStorage.parentRemoved) w.confirmRemoved = ['chat0']
    if (sessionStorage.parentPurged) w.confirmPurged = ['chat0']
  })
  await enter(page)
  await page.locator('[data-chat=chat0]').first().click()
  await expect(page.locator('.thread-main')).toContainText('查看配色')
  await page.evaluate(async () => {
    sessionStorage.setItem(
      'library:chat0:check',
      JSON.stringify({
        turns: [
          {
            id: 'round',
            items: [
              { id: 'q-side', turnId: 'round', kind: 'userMessage', text: '按钮的颜色是什么？' },
              { id: 'a-side', turnId: 'round', kind: 'agentMessage', text: '按钮使用浅蓝色。' },
            ],
          },
        ],
        meta: { name: '配色细节' },
        complete: true,
        revision: 1,
      }),
    )
    await (window as any).panetideFlush()
    sessionStorage.sideOffline = '1'
  })
  await page.reload()
  await page.getByLabel('搜索聊天', { exact: true }).click()
  await page.locator('.dialog.search input').fill('浅蓝色')
  await page.getByRole('button', { name: '1 处匹配' }).first().click()
  await expect(page.locator('.hit-lines button')).toContainText('侧聊')
  await page.locator('.hit-lines button').click()
  await expect(page.locator('.thread-companion [data-message="a-side"]')).toHaveAttribute(
    'data-found',
    'true',
  )
  await photo(page, 'find-side')
  await page.getByLabel('关闭查找').click()
  await page.getByLabel('对话面板', { exact: true }).click()
  const menu = page.locator('.pt-directory')
  await expect(menu).not.toContainText(/新建侧边聊天|打开终端/)
  await menu.getByText('配色细节').click()
  const side = page.locator('.thread-companion')
  await expect(side).toContainText('按钮使用浅蓝色。')
  await expect(side).toContainText('当前侧聊只读')
  await expect(page.getByLabel('新建标签页', { exact: true })).toHaveCount(0)
  await page.getByRole('tab', { name: '配色细节' }).click({ button: 'right' })
  await expect(page.getByRole('menuitem', { name: '关闭标签页' })).toBeVisible()
  await expect(page.getByRole('menuitem', { name: /重命名|归档/ })).toHaveCount(0)
  await photo(page, 'side-offline')
  await page.getByRole('menuitem', { name: '删除', exact: true }).click()
  await expect(side).toHaveCount(0)
  await expect.poll(() => page.evaluate(() => sessionStorage.getItem('library:chat0:check'))).toBeNull()
  expect(await page.evaluate(() => (window as any).removedSides)).toBeUndefined()
  await expect(page.locator('.thread-main')).toContainText('查看配色')
  expect(await page.evaluate(() => (window as any).stats.attach)).toBe(0)
  // The other device removed the parent in the meantime. Its list entry and
  // its native thread can disappear at different times.
  const pending = () =>
    page.evaluate(() =>
      Object.keys(localStorage)
        .filter((k) => k.endsWith('.removals'))
        .flatMap((k) => JSON.parse(localStorage.getItem(k)!)),
    )
  await expect.poll(pending).toHaveLength(2)
  await page.evaluate(async () => {
    await (window as any).panetideFlush()
    for (const key of Object.keys(sessionStorage).filter((k) => k.startsWith('mockConnection'))) {
      const c = JSON.parse(sessionStorage.getItem(key)!)
      c.profile.chats = []
      c.profile.version++
      sessionStorage.setItem(key, JSON.stringify(c))
    }
    delete sessionStorage.sideOffline
    sessionStorage.parentRemoved = '1'
  })
  await page.reload()
  await expect.poll(() => page.evaluate(() => (window as any).purgeCheck)).toContain('chat0')
  await expect.poll(pending).toHaveLength(1)
  expect((await pending())[0]).toMatchObject({ side: 'check', id: 'chat0' })
  await page.evaluate(() => {
    sessionStorage.parentPurged = '1'
  })
  await page.reload()
  await expect.poll(pending).toEqual([])
  expect(
    await page.evaluate(() => [(window as any).removedSides, (window as any).deleteCalls].some(Boolean)),
  ).toBe(false)
})

test('live Codex uses the visible turn as disk anchor when native and journal page lengths differ', async ({
  page,
}) => {
  await page.addInitScript(() => {
    const w = window as any
    w.structuredHistory = 'codex'
    const turns = Array.from({ length: 54 }, (_, n) => ({
      id: 't' + n,
      items: [
        { id: 'q' + n, turnId: 't' + n, kind: 'userMessage', text: '检查 ' + n },
        { id: 'a' + n, turnId: 't' + n, kind: 'agentMessage', text: '回复 ' + n },
        { id: 'e' + n, turnId: 't' + n, kind: 'turnEnd', text: '', status: 'completed' },
      ],
    }))
    sessionStorage.setItem('library:chat0:', JSON.stringify({ turns, complete: true, revision: 3 }))
    w.transcript = [
      { type: 'historyStart' },
      ...turns.slice(-20).flatMap((b) => b.items.map((e) => ({ ...e, type: 'item' }))),
      { type: 'historyEnd', more: true },
    ]
  })
  await enter(page)
  await page.locator('[data-chat=chat0]').first().click()
  const main = page.locator('.pane.active .thread-main')
  await expect(main.locator('.pt-user')).toHaveCount(20)
  await main.getByText('查看更早的消息').click()
  await expect(main.locator('.pt-user')).toHaveCount(50)
  await main.getByText('查看更早的消息').click()
  await expect(main.locator('.pt-user')).toHaveCount(54)
  await expect(main.getByText('查看更早的消息')).toHaveCount(0)
  expect(
    await main
      .locator('.pt-user')
      .evaluateAll((rows) => rows.map((r) => r.getAttribute('data-message'))),
  ).toEqual(Array.from({ length: 54 }, (_, i) => 'q' + i))
  expect(
    await page.evaluate(() => ((window as any).inputs || []).filter((m: any) => m.op === 'older')),
  ).toEqual([])
})
test('in-thread find locates an unloaded result without moving to a different filter or occurrence', async ({
  page,
}) => {
  await page.addInitScript(() => {
    const w = window as any
    w.structuredHistory = 'codex'
    const turns = Array.from({ length: 34 }, (_, i) => ({
      id: 't' + i,
      items: [
        {
          id: 'q' + i,
          turnId: 't' + i,
          kind: 'userMessage',
          text: i === 1 ? '标记甲，标记乙' : '提问' + i,
        },
        { id: 'a' + i, turnId: 't' + i, kind: 'agentMessage', text: '标记' + i },
        { id: 'e' + i, turnId: 't' + i, kind: 'turnEnd', text: '', status: 'completed' },
      ],
    }))
    sessionStorage.setItem('library:chat0:', JSON.stringify({ turns, complete: true, revision: 2 }))
    w.transcript = [
      { type: 'historyStart' },
      ...turns.slice(-20).flatMap((b) => b.items.map((e) => ({ ...e, type: 'item' }))),
      { type: 'historyEnd', more: true },
    ]
  })
  await enter(page)
  await page.locator('[data-chat=chat0]').first().click()
  await expect(page.locator('.thread-main .pt-user')).toHaveCount(20)
  await field(page).press('Meta+f')
  const scope = page.getByLabel('查找范围', { exact: true })
  await scope.selectOption({ label: '我发送的' })
  await page.getByLabel('在对话中查找').fill('标记')
  await expect(page.locator('[data-message="q1"]')).toHaveAttribute('data-found', 'true')
  await expect(scope).toHaveValue('我发送的')
  await expect(page.locator('.pt-find small')).toHaveText('1 / 2')
  await page.getByLabel('下一个结果').click()
  await expect(page.locator('.pt-find small')).toHaveText('2 / 2')
  await expect
    .poll(() =>
      page.evaluate(() => Array.from(CSS.highlights.get('pt-match-current') ?? [])[0]?.startOffset),
    )
    .toBe(4)
  await photo(page, 'find-occurrence')
  await page.getByLabel('关闭查找').click()
  await expect.poll(() => page.evaluate(() => CSS.highlights.size)).toBe(0)
})

test('reused assistant item IDs jump to the right turn from both search surfaces', async ({ page }) => {
  await page.addInitScript(() => {
    const w = window as any
    w.structuredHistory = 'codex'
    w.transcript = ['one', 'two'].flatMap((turnId) => [
      { type: 'item', turnId, id: 'q-' + turnId, kind: 'userMessage', text: '测试 ' + turnId },
      { type: 'item', turnId, id: 'm', kind: 'agentMessage', text: '识别符号 ' + turnId },
      { type: 'item', turnId, id: 'end-' + turnId, kind: 'turnEnd', text: '', status: 'completed' },
    ])
  })
  await enter(page)
  await page.locator('[data-chat=chat0]').first().click()
  const responses = page.locator('.thread-main .pt-response')
  await expect(responses).toHaveCount(2)
  await field(page).press('Meta+f')
  await page.getByLabel('在对话中查找').fill('识别符号')
  await expect(responses.first()).toHaveAttribute('data-found', 'true')
  await page.getByLabel('下一个结果').click()
  await expect(responses.last()).toHaveAttribute('data-found', 'true')
  await page.getByLabel('关闭查找').click()
  await page.getByLabel('搜索聊天', { exact: true }).click()
  await page.locator('.dialog.search input').fill('识别符号')
  await page.getByRole('button', { name: '2 处匹配' }).first().click()
  await page.locator('.hit-lines button').filter({ hasText: 'two' }).click()
  await expect(responses.last()).toHaveAttribute('data-found', 'true')
})

test('reconnection removes confirmed copies only, never simply because the server list is empty', async ({
  page,
}) => {
  await page.addInitScript(() => {
    const w = window as any
    w.structuredHistory = 'codex'
    if (sessionStorage.receipt) w.confirmRemoved = ['chat0']
  })
  await enter(page)
  await expect(page.locator('[data-chat="chat0"]').first()).toBeVisible()
  await page.evaluate(() => {
    for (const key of Object.keys(sessionStorage).filter((key) => key.startsWith('mockConnection'))) {
      const c = JSON.parse(sessionStorage.getItem(key)!)
      c.profile.chats = []
      c.profile.version++
      sessionStorage.setItem(key, JSON.stringify(c))
    }
    sessionStorage.setItem('library:chat0:', JSON.stringify({ turns: [] }))
  })
  await page.reload()
  await expect.poll(() => page.evaluate(() => (window as any).removedCheck)).toContain('chat0')
  expect(await page.evaluate(() => sessionStorage.getItem('library:chat0:'))).toBeTruthy()
  await page.evaluate(() => {
    sessionStorage.receipt = 'yes'
  })
  await page.reload()
  await expect.poll(() => page.evaluate(() => sessionStorage.getItem('library:chat0:'))).toBeNull()
})
test('offline deletion survives restart and purges native history when the same account reconnects', async ({
  page,
}) => {
  await page.addInitScript(() => {
    const w = window as any
    w.structuredHistory = 'codex'
    if (sessionStorage.away) w.restoreError = '需要验证身份'
  })
  await enter(page)
  await page.locator('[data-chat="chat0"]').first().click()
  await expect(field(page)).toBeVisible()
  await page.evaluate(() => {
    sessionStorage.away = '1'
  })
  await page.reload()
  const row = page.locator('.chat [data-chat="chat0"]').first()
  await expect(row).toBeVisible()
  await row.click({ button: 'right' })
  await page.getByRole('menuitem', { name: '删除', exact: true }).click()
  await expect(page.locator('.dialog')).toHaveCount(0)
  await expect(page.getByRole('status').filter({ hasText: '对话已删除' })).toBeVisible()
  await photo(page, 'offline-remove')
  await expect(row).toHaveCount(0)
  expect(await page.evaluate(() => (window as any).deletions?.length || 0)).toBe(0)
  await page.reload()
  await expect(page.locator('.app')).toBeVisible()
  await expect(row).toHaveCount(0)
  await page.evaluate(() => {
    delete sessionStorage.away
  })
  await page.reload()
  await expect
    .poll(() => page.evaluate(() => (window as any).deletions?.map((a: any) => [a.chatId, a.native])))
    .toEqual([['chat0', true]])
  await expect(row).toHaveCount(0)
})

test('deleting a companion removes only that room and survives offline retries and stale lists', async ({
  page,
}) => {
  await page.addInitScript(() => {
    const w = window as any
    w.structuredHistory = 'codex'
    w.sideRows = [
      { id: 's1', name: '待删除侧聊' },
      { id: 's2', name: '保留侧聊' },
    ]
    w.offlineSide = !sessionStorage.connectedAgain
  })
  await enter(page)
  const primary = page.locator('.chat [data-chat="chat0"]').first()
  await primary.click()
  await expect(field(page)).toBeEnabled()
  await field(page).fill('主对话草稿')
  await page.evaluate(() => {
    for (const k of ['s1', 's2'])
      sessionStorage.setItem('library:chat0:' + k, JSON.stringify({ turns: [] }))
  })
  const open = page.getByLabel('对话面板', { exact: true })
  await open.click()
  const menu = page.locator('.pt-directory')
  await menu.getByText('待删除侧聊').click({ button: 'right' })
  await page.getByRole('menuitem', { name: '删除', exact: true }).click()
  await expect(page.locator('.dialog')).toHaveCount(0)
  await expect(page.getByRole('status').filter({ hasText: '对话已删除' })).toBeVisible()
  await expect.poll(() => page.evaluate(() => (window as any).removedSides?.[0]?.child)).toBe('s1')
  await expect.poll(() => page.evaluate(() => sessionStorage.getItem('library:chat0:s1'))).toBeNull()
  await page.evaluate(() => {
    const w = window as any
    w.emitChat({ type: 'sides', rows: w.sideRows })
    w.emitChat({ type: 'selected', id: 's1', name: '待删除侧聊' })
  })
  await open.click()
  await expect(menu.getByText('保留侧聊')).toBeVisible()
  await expect(menu.getByText('待删除侧聊')).toHaveCount(0)
  await expect(field(page)).toHaveValue('主对话草稿')
  await expect(primary).toBeVisible()
  expect(await page.evaluate(() => sessionStorage.getItem('library:chat0:s2'))).toBeTruthy()
  await page.evaluate(() => {
    sessionStorage.connectedAgain = 'yes'
  })
  await page.reload()
  await expect
    .poll(() => page.evaluate(() => (window as any).removedSides))
    .toEqual([{ chatId: 'chat0', child: 's1' }])
  await expect(primary).toBeVisible()
  expect(await page.evaluate(() => (window as any).deleteCalls || 0)).toBe(0)
})

test('a complete live command survives an offline reopen and a deferred native replay', async ({
  page,
}) => {
  await page.addInitScript(() => {
    const w = window as any
    w.structuredHistory = 'codex'
    if (sessionStorage.away) w.restoreError = '需要验证身份'
    const t = 'cmd-turn'
    const deferred = !!sessionStorage.shorter
    const output =
      'BEGIN\n' + 'abc123中文\n'.repeat(7000) + 'MIDDLE\n' + 'abc123中文\n'.repeat(7500) + 'END'
    const item = {
      type: 'item',
      kind: 'commandExecution',
      id: 'actual',
      turnId: t,
      text: 'cat work.txt',
    }
    w.transcript = [
      ...(deferred ? [{ type: 'historyStart' }] : [{ type: 'working', turnId: t }]),
      { type: 'item', kind: 'userMessage', id: 'user', turnId: t, text: '检查文件' },
      ...(deferred
        ? []
        : [
            { ...item, status: 'inProgress' },
            { type: 'output', id: 'actual', turnId: t, text: output.slice(0, 35000) },
          ]),
      { ...item, status: 'completed', ...(deferred ? { expandOutput: true } : { output }) },
      { type: 'item', kind: 'agentMessage', id: 'reply', turnId: t, text: '检查完毕' },
      { type: 'item', kind: 'turnEnd', turnId: t, id: 'end', status: 'completed', text: '' },
      ...(deferred
        ? [{ type: 'historyEnd', more: false }]
        : [{ type: 'done', turnId: t, status: 'completed' }]),
    ]
  })
  await enter(page)
  const main = page.locator('.pane.active .thread-main')
  const output = main.locator('.pt-shell pre')
  const check = async () => {
    const row = main.locator('[data-message="actual"] > button').first()
    await expect(row).toBeVisible()
    if ((await row.getAttribute('aria-expanded')) !== 'true') await row.click()
    await expect(output).toContainText('MIDDLE')
    expect(await output.evaluate((el) => el.textContent)).toBe(
      'BEGIN\n' + 'abc123中文\n'.repeat(7000) + 'MIDDLE\n' + 'abc123中文\n'.repeat(7500) + 'END',
    )
    expect(
      await page.evaluate(
        () => (window as any).inputs?.filter((v: any) => v.op === 'itemOutput').length || 0,
      ),
    ).toBe(0)
  }
  await page.locator('[data-chat=chat0]').first().click()
  await check()
  await expect
    .poll(() => page.evaluate(() => sessionStorage.getItem('library:chat0:')?.includes('MIDDLE')))
    .toBe(true)
  await page.evaluate(() => {
    sessionStorage.away = '1'
    sessionStorage.shorter = '1'
  })
  await page.reload()
  await check()
  await page.evaluate(() => delete sessionStorage.away)
  await page.reload()
  await expect(field(page)).toBeEnabled()
  await check()
})

test('a missing native delete method waits for a new connection without losing the marker', async ({
  page,
}) => {
  await page.addInitScript(() => {
    const w = window as any
    w.structuredHistory = 'qoder'
    if (!sessionStorage.upgraded) w.deleteError = 'PT_DELETE_UNSUPPORTED'
  })
  await enter(page)
  const row = page.locator('.chat [data-chat="chat0"]').first()
  await row.click({ button: 'right' })
  await page.getByRole('menuitem', { name: '删除', exact: true }).click()
  await expect(row).toHaveCount(0)
  await expect.poll(() => page.evaluate(() => (window as any).deleteCalls)).toBe(1)
  await page.waitForTimeout(1300)
  expect(await page.evaluate(() => (window as any).deleteCalls)).toBe(1)
  await expect(page.locator('body')).not.toContainText('PT_DELETE_UNSUPPORTED')
  await page.evaluate(() => {
    sessionStorage.upgraded = 'yes'
  })
  await page.reload()
  await expect.poll(() => page.evaluate(() => (window as any).deleted?.native)).toBe(true)
  await expect(row).toHaveCount(0)
})

test('recovery holds a submitted message until attach and sends it once', async ({ page }) => {
  await page.addInitScript(() => {
    ;(window as any).structuredHistory = 'codex'
  })
  await enter(page)
  await page.evaluate(() => {
    const w = window as any
    w.attachBarrier = new Promise<void>((done) => {
      w.continueAttach = done
    })
  })
  await page.locator('[data-chat="chat0"]').first().click()
  await expect(page.locator('.pt-restoring')).toBeVisible()
  await field(page).fill('恢复后发送')
  await field(page).press('Enter')
  await expect(field(page)).toHaveValue('')
  await field(page).fill('保留草稿')
  await page.evaluate(() => (window as any).continueAttach())
  await expect
    .poll(() =>
      page.evaluate(() => ((window as any).inputs || []).filter((m: any) => m.op === 'send').length),
    )
    .toBe(1)
  await expect(field(page)).toHaveValue('保留草稿')
})
