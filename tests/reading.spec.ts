import { test, expect, type Page } from '@playwright/test'
import { mockIpc, startChat } from './ipc'

async function setup(page: Page) {
  await mockIpc(page)
  await page.addInitScript(() => {
    const w = window as any
    // The refresh mock must report the same chats as the persisted bootstrap.
    if (sessionStorage.mockConnection) w.blankAccount = true
    w.sideRows = [
      { id: 's1', name: '架构审阅' },
      { id: 's2', name: '窗口尺寸' },
    ]
    w.transcript = Array.from({ length: 23 }, (_, i) =>
      [
        { id: 'user' + i, kind: 'userMessage', text: '对话内容不应存到界面配置 ' + i },
        {
          id: 'step' + i,
          kind: 'commandExecution',
          text: 'command-body-' + i,
          output: 'ok',
          status: 'completed',
        },
        {
          id: 'answer' + i,
          kind: 'agentMessage',
          phase: 'final_answer',
          text: '检查已完成，讨论下一阶段。',
        },
        { id: 'end' + i, kind: 'turnEnd', text: '', status: 'completed', durationMs: 1200 },
      ].map((entry) => ({ ...entry, type: 'item', turnId: 'part-' + i })),
    ).flat()
  })
  await page.setViewportSize({ width: 1500, height: 820 })
  await page.goto('/')
  await page.locator('.welcome-add').click()
  await page.locator('.quick-host:enabled').first().click()
  await page.getByLabel('返回工作区', { exact: true }).click()
  await page.locator('.nav-actions button').first().click()
  await startChat(page)
  await page.evaluate(() => {
    const w = window as any
    const conn = JSON.parse(sessionStorage.mockConnection)
    conn.profile.chats.push(w.created.at(-1))
    sessionStorage.mockConnection = JSON.stringify(conn)
  })
}
test('per-chat tabs, width, scrolling and work disclosures survive a restart with no text in layout', async ({
  page,
}) => {
  await setup(page)
  const tab = (name: string) => page.getByRole('tab', { name })
  for (const title of ['架构审阅', '窗口尺寸']) {
    await page.getByLabel('对话面板', { exact: true }).click()
    await page.locator('.pt-directory .pt-side-item').filter({ hasText: title }).click()
    await expect(tab(title)).toHaveAttribute('aria-selected', 'true')
  }
  await page.getByLabel('侧聊消息', { exact: true }).fill('仅属于这条侧聊的草稿')
  const divider = page.locator('.pt-divider')
  const point = await divider.boundingBox()
  await page.mouse.move(point!.x + 3, 270)
  await page.mouse.down()
  await page.mouse.move(point!.x - 85, 270, { steps: 6 })
  await page.mouse.up()
  const x = (await divider.boundingBox())!.x
  const log = page.locator('.pane.active .thread-main .thread-log')
  const work = log.locator('.pt-turn').nth(5).locator('.pt-fold button').first()
  await work.click()
  await expect(work).toHaveAttribute('aria-expanded', 'true')
  await log.evaluate((el) => (el.scrollTop = 1050))
  await page.waitForTimeout(740)
  const top = await log.evaluate((el) => el.scrollTop)
  expect(top).toBeGreaterThan(300)
  const state = await page.evaluate(() =>
    Object.entries(localStorage).filter(([k]) => k.startsWith('panetide.chat-view.')),
  )
  expect(state).toHaveLength(1)
  expect(JSON.stringify(state)).not.toMatch(/command-body|对话内容|检查已完成|架构审阅|这条侧聊/)
  const locate = async () =>
    log.evaluate((el) => {
      const top = el.getBoundingClientRect().top
      return Array.from(el.querySelectorAll<HTMLElement>('[data-pt-turn]'))
        .map((t) => [t.dataset.ptTurn, t.getBoundingClientRect().top - top] as const)
        .find((t) => t[1] > 0)
    })
  const anchor = await locate()
  await page.reload()
  await expect(tab('窗口尺寸')).toHaveAttribute('aria-selected', 'true')
  await expect(tab('架构审阅')).toHaveAttribute('aria-selected', 'false')
  await expect(page.getByLabel('侧聊消息', { exact: true })).toHaveValue('仅属于这条侧聊的草稿')
  expect(Math.abs((await divider.boundingBox())!.x - x)).toBeLessThan(3)
  await expect(work).toHaveAttribute('aria-expanded', 'true')
  await page.waitForTimeout(300)
  const after = await locate()
  console.log('reading', { top, now: await log.evaluate((el) => el.scrollTop), anchor, after })
  expect(after![0]).toBe(anchor![0])
  expect(Math.abs(after![1] - anchor![1])).toBeLessThan(3)
  expect(await page.evaluate(() => ((window as any).inputs || []).map((r: any) => r.op))).not.toContain(
    'send',
  )
  const opened = await page.evaluate(() =>
    ((window as any).inputs || []).filter((r: any) => r.op === 'side').map((r: any) => r.action || r.id),
  )
  expect(opened).toEqual(['s2'])
  if (process.env.PT_REVIEW && test.info().project.name === 'mac-webkit')
    await page.screenshot({ path: process.env.PT_REVIEW + '/restored.png' })
  await page.locator('.nav-actions button').first().click()
  await startChat(page)
  await expect(page.locator('.pane.active .pt-tabs')).toHaveCount(0)
  await page.locator('.pane.active').getByLabel('对话面板', { exact: true }).click()
  await page.locator('.pt-directory .pt-side-item').first().click()
  expect(
    Math.abs((await page.locator('.pane.active .pt-divider').boundingBox())!.x - x),
  ).toBeGreaterThan(45)
})
test('an unsent side tab survives close with no server-side creation', async ({ page }) => {
  await setup(page)
  await page.getByLabel('对话面板', { exact: true }).click()
  await page.getByRole('button', { name: '新建侧边聊天' }).click()
  await page.getByLabel('侧聊消息', { exact: true }).fill('不创建原生侧聊')
  await page.waitForTimeout(450)
  await page.reload()
  await expect(page.getByLabel('侧聊消息', { exact: true })).toHaveValue('不创建原生侧聊')
  expect(
    await page.evaluate(() =>
      ((window as any).inputs || []).filter((m: any) => ['send', 'side', 'shell'].includes(m.op)),
    ),
  ).toEqual([])
})

test('memory pressure drops hidden markup and keeps its connection, location, draft and work', async ({
  page,
}) => {
  await setup(page)
  const main = page.locator('.pane.active .thread-main')
  const log = main.locator('.thread-log')
  const editor = main.locator('textarea')
  await editor.fill('保留文字')
  const fold = main.locator('.pt-turn').nth(4).locator('.pt-fold button').first()
  await fold.click()
  await expect(fold).toHaveAttribute('aria-expanded', 'true')
  await log.evaluate((el) => (el.scrollTop = 818))
  await page.waitForTimeout(420)
  const id = await page.locator('.pane.active').getAttribute('data-id')
  await page.locator('.nav-actions button').first().click()
  await expect(page.locator('.retained-terminal .pt-turn')).toHaveCount(23)
  await page.evaluate(() => window.dispatchEvent(new Event('panetide:memory-pressure')))
  await expect(page.locator('.retained-terminal .pt-turn')).toHaveCount(0)
  expect(await page.evaluate(() => (window as any).stats.detach)).toBe(0)
  await page
    .locator('[data-chat="' + id + '"]')
    .first()
    .click()
  await expect(editor).toHaveValue('保留文字')
  await expect(fold).toHaveAttribute('aria-expanded', 'true')
  expect(await page.evaluate(() => (window as any).stats.attach)).toBe(1)
  await expect.poll(() => log.evaluate((el) => el.scrollTop)).toBeGreaterThan(700)
})

test('reading a paragraph in a narrow pane holds position through resize and token arrival', async ({
  page,
}) => {
  await setup(page)
  const log = page.locator('.thread-main .thread-log')
  const nav = log.locator('.pt-nav')
  await expect(nav).toBeVisible()
  await page.evaluate(() => {
    const emit = (window as any).emitChat
    emit({ type: 'working', turnId: 'active' })
    emit({
      type: 'item',
      turnId: 'active',
      kind: 'agentMessage',
      id: 'test-answer',
      text: Array.from(
        { length: 15 },
        (_, n) => '第' + n + '段 ' + '切换到分屏时，页面应保留原有的阅读位置。'.repeat(6),
      ).join('\n\n'),
    })
  })
  const line = log.locator('[data-message="test-answer"] p').nth(6)
  await expect(line).toBeVisible()
  await line.evaluate((node) => {
    const log = node.closest('.thread-log')!
    log.scrollTop += node.getBoundingClientRect().top - log.getBoundingClientRect().top - 46
  })
  const offset = () =>
    line.evaluate(
      (node) =>
        node.getBoundingClientRect().top - node.closest('.thread-log')!.getBoundingClientRect().top,
    )
  await page.waitForTimeout(325)
  expect(Math.abs((await offset()) - 46)).toBeLessThan(2)
  await page.setViewportSize({ width: 875, height: 760 })
  await expect(nav).toHaveCount(0)
  await expect(log.locator('.pt-latest')).toBeVisible()
  await page.waitForTimeout(230)
  expect(Math.abs((await offset()) - 46)).toBeLessThan(2)
  await log.locator('.pt-latest').click()
  await expect(log.locator('.pt-latest')).toBeHidden({ timeout: 180 })
  await expect
    .poll(() => log.evaluate((el) => el.scrollHeight - el.clientHeight - el.scrollTop))
    .toBeLessThan(2)
  await page.waitForTimeout(190)
  await log.evaluate((el) => (el.scrollTop -= 26))
  await page.waitForTimeout(100)
  const pause = await log.evaluate((el) => el.scrollTop)
  await page.evaluate(() =>
    (window as any).emitChat({
      type: 'delta',
      turnId: 'active',
      kind: 'agentMessage',
      id: 'test-answer',
      text: '\n\n输出中\n\n新的段落',
    }),
  )
  await expect(log).toContainText('新的段落')
  await page.waitForTimeout(220)
  expect(Math.abs((await log.evaluate((el) => el.scrollTop)) - pause)).toBeLessThan(2)
  await page.setViewportSize({ width: 1440, height: 815 })
  await expect(nav).toBeVisible()
})
