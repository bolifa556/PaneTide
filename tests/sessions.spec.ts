import { test, expect, type Page } from '@playwright/test'
import { mockIpc, startChat } from './ipc'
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
  await page.getByLabel('返回工作区', { exact: true }).click()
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
  await expect(main.locator('.pt-restoring')).toHaveText('正在恢复对话…')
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
  await expect(page.getByRole('checkbox', { name: /同时删除 Antigravity 原生记录/ })).not.toBeChecked()
  await photo(page, 'delete-antigravity', '.dialog')
  await page.getByRole('button', { name: '原生记录说明' }).click()
  await expect(page.getByRole('checkbox', { name: /同时删除 Antigravity 原生记录/ })).not.toBeChecked()
})
test('native failure details never expose provider output and only affect the current chat', async ({
  page,
}) => {
  await enter(page)
  await page.locator('.nav-actions>button').first().click()
  await startChat(page)
  await page.evaluate(() => {
    const w = window as any
    w.emitChat({ type: 'working', turnId: 'failed' })
    w.emitChat({ type: 'startupFailure', op: 'session/load', rpcCode: -32000, message: 'private-text' })
    w.exitChat(81)
  })
  await expect(page.getByText(/无法恢复原对话/)).toBeVisible()
  await page.getByRole('button', { name: '详细信息' }).click()
  await expect(page.locator('.pt-session-detail')).toContainText('读取原对话')
  await expect(page.locator('.pt-session-detail')).toContainText('-32000')
  await expect(page.locator('body')).not.toContainText(/联系管理员|private-text/)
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
    if (theme === '深色') {
      await card.locator('.persistent').click()
      await expect(canvas).toHaveAttribute('data-orbit', 'true')
      await page.waitForTimeout(260)
    }
    if (theme === '晨雾') await card.locator('.persistent').click()
    await photo(page, 'effort-' + theme, '.model-flyout')
    if (theme === '潮汐') {
      await page.emulateMedia({ reducedMotion: 'reduce' })
      await expect(canvas).toBeHidden()
    }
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
  await page.locator('.dialog').getByRole('button', { name: '删除', exact: true }).click()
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
  await page.getByRole('button', { name: '2 条消息' }).click()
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
