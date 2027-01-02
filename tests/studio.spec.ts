import { test, expect, type Page } from '@playwright/test'
import { leaveSettings, mockIpc, startChat } from './ipc'

async function shot(page: Page, name: string) {
  if (!process.env.PT_REVIEW || test.info().project.name !== 'mac-webkit') return
  await page.waitForTimeout(310)
  await page.screenshot({ path: process.env.PT_REVIEW + '/' + name + '.png' })
}
async function theme(page: Page, name = '浅色') {
  await page.getByText('外观设置', { exact: true }).first().click()
  await page.getByText(name, { exact: true }).first().click()
  await page.getByRole('button', { name: '纯色', exact: true }).click()
  await page.keyboard.press('Escape')
  await expect(page.locator('.thread-main')).toBeVisible()
}
async function open(page: Page, waiting = false, personal = false) {
  await mockIpc(page)
  await page.goto('/')
  await page.locator('.welcome-add').click()
  await page.locator('.quick-host:enabled').first().click()
  await leaveSettings(page)
  await page.locator('.choose-agent').click()
  await page.locator('.agent-options [role=group] [role=menuitem]').last().click()
  if (waiting)
    await page.evaluate(() => {
      ;(window as any).keepOpening = true
    })
  if (personal) {
    await page.getByLabel('选择对话 Agent').click()
    await page.getByRole('group', { name: '本机' }).getByRole('menuitem').click()
  }
  await startChat(page, !waiting)
  return page.locator('.thread-main .thread-editor textarea')
}
const emit = async (page: Page, ...rows: object[]) =>
  page.evaluate((rows) => {
    const w = window as any
    for (const row of rows) w.emitChat(row)
  }, rows)
const prior = [
  { type: 'item', id: 'q', turnId: 'one', kind: 'userMessage', text: '检查当前项目的连接状态' },
  { type: 'item', id: 'a', turnId: 'one', kind: 'agentMessage', text: '连接正常，项目文件已就绪。' },
  { type: 'item', id: 'end', turnId: 'one', kind: 'turnEnd', status: 'completed' },
]
test('first launch status follows the question in the reply column', async ({ page }) => {
  const field = await open(page, true)
  const status = page.locator('.thread-main .thread-log .pt-starting')
  await expect(status).toHaveText('正在启动 Codex')
  await expect(page.locator('.thread-main .opening')).toHaveCount(0)
  await expect(page.locator('.pt-pending')).toContainText('建立测试连接')
  const column = (await page.locator('.thread-log .thread-column').boundingBox())!
  const question = (await page.locator('.pt-pending').boundingBox())!
  const hint = (await status.boundingBox())!
  expect(Math.abs(hint.x - column.x)).toBeLessThan(2)
  expect(hint.y).toBeGreaterThanOrEqual(question.y + question.height - 1)
  expect(hint.y - question.y - question.height).toBeLessThan(38)
  await expect(field).toBeEditable()
  await expect(page.locator('.thread-main [aria-label="停止"]')).toBeEnabled()
  await shot(page, 'opening')
})
test('native conflict replaces only composer, retry keeps history and draft', async ({ page }) => {
  const field = await open(page)
  await field.fill('尚未发送的草稿')
  await emit(page, ...prior, { type: 'loaded', locked: true, capabilities: { fork: true } })
  await expect(page.getByText('当前对话暂时只读')).toBeVisible()
  await expect(page.locator('.pt-lock button')).toHaveCount(1)
  await expect(field).toHaveCount(0)
  await expect(page.locator('.thread-question')).toHaveText(prior[0].text!)
  await shot(page, 'writer')
  await page.setViewportSize({ width: 730, height: 610 })
  await shot(page, 'writer-small')
  await page.locator('.pt-lock button').first().click()
  await expect(field).toHaveValue('尚未发送的草稿')
  await expect(page.locator('.thread-question')).toHaveCount(1)
})
test('retry, work progress, tabs and live connection handoff stay scoped', async ({ page }) => {
  const field = await open(page)
  await emit(
    page,
    ...prior,
    { type: 'working', turnId: 'live' },
    { type: 'thinking', id: 's', turnId: 'live', text: '**Checking recent progress**' },
  )
  await expect(page.locator('.pt-work')).toHaveText('Checking recent progress')
  const button = page.locator('.thread-send')
  await expect(button).toHaveAttribute('aria-label', '停止')
  const box = await button.boundingBox()
  await field.fill('顺便核对下工作区')
  await expect(button).toHaveCount(1)
  await expect(button).toHaveAttribute('aria-label', '发送')
  expect(await button.boundingBox()).toEqual(box)
  await field.fill('')
  await expect(button).toHaveAttribute('aria-label', '停止')
  await field.fill('顺便核对下工作区')
  await shot(page, 'progress')
  await emit(page, { type: 'retrying', turnId: 'live', message: '正在重新连接… 2/5' })
  await expect(page.locator('.pt-work')).toHaveText('正在重新连接… 2/5')
  await expect(page.locator('.thread-send')).toHaveCount(1)
  await shot(page, 'retrying')
  await emit(page, {
    type: 'item',
    id: 'tool',
    turnId: 'live',
    kind: 'commandExecution',
    text: 'pwd',
    title: '检查项目路径',
    status: 'inProgress',
  })
  await expect(page.locator('.pt-shine')).toHaveText('检查项目路径')
  await page.getByLabel('对话面板', { exact: true }).click()
  await page.getByRole('button', { name: '新建侧边聊天' }).click()
  const side = page.locator('.thread-companion textarea')
  await expect(side).toHaveAttribute('placeholder', '和 Codex 一起工作')
  await side.fill('侧边草稿')
  await shot(page, 'side')
  const reconnect = (attempt: number) =>
    page.evaluate((attempt) => {
      const w = window as any
      w.emitPane('panetide-transport', { channels: [w.lastChatChannel], attempt })
    }, attempt)
  await reconnect(1)
  await expect(page.locator('.thread-main .pt-restoring')).toContainText('正在重新连接… 1/3')
  await expect(page.locator('.thread-question')).toHaveCount(1)
  await expect(side).toHaveValue('侧边草稿')
  await expect(field).toHaveValue('顺便核对下工作区')
  await reconnect(0)
  await expect(page.locator('.pt-restoring')).toHaveCount(0)
  await expect(side).toHaveValue('侧边草稿')
  expect(
    await page.evaluate(() => ((window as any).inputs || []).filter((v: any) => v.op === 'send')),
  ).toHaveLength(0)
})
async function paste(field: ReturnType<Page['locator']>, text: string) {
  await field.evaluate((el, text) => {
    const ev = new Event('paste', { bubbles: true, cancelable: true })
    Object.defineProperty(ev, 'clipboardData', { value: { files: [], getData: () => text } })
    el.dispatchEvent(ev)
  }, text)
}
const long = '实验一 实验二 这些数据是否合理？\n'.repeat(110)
test('mixed paste, selection, undo, redo, attachments and history are one editor', async ({ page }) => {
  const field = await open(page)
  await emit(page, ...prior)
  await field.fill('甲乙')
  await field.evaluate((el) => (el as HTMLTextAreaElement).setSelectionRange(1, 1))
  await paste(field, long)
  const cards = page.locator('.thread-editor .pt-paste')
  await expect(cards).toHaveCount(1)
  expect((await cards.first().boundingBox())!.width).toBeLessThanOrEqual(200)
  await shot(page, 'paste')
  await cards.first().locator('.pt-paste-open').click()
  await expect(page.getByRole('dialog').locator('pre')).toHaveText(long)
  await page.keyboard.press('Escape')
  await cards.first().getByText('在文本框中显示').click()
  await expect(field).toHaveValue('甲' + long + '乙')
  await field.press('Meta+z')
  await expect(cards).toHaveCount(1)
  await field.press('Meta+Shift+z')
  await expect(field).toHaveValue('甲' + long + '乙')
  await field.press('Meta+z')
  await paste(field, long + '第二段')
  await expect(cards).toHaveCount(2)
  await page
    .locator('.thread-main input[type=file]')
    .setInputFiles({ name: 'a.txt', mimeType: 'text/plain', buffer: Buffer.from('one') })
  await page.getByLabel('移除 a.txt').click()
  await field.press('Control+z')
  await expect(page.getByLabel('移除 a.txt')).toHaveCount(1)
  await field.press('Control+y')
  await expect(page.getByLabel('移除 a.txt')).toHaveCount(0)
  await field.press('Home')
  await field.evaluate((el) => (el as HTMLTextAreaElement).setSelectionRange(0, 0))
  await field.press('ArrowUp')
  await expect(field).toHaveValue(prior[0].text!)
  await expect(cards).toHaveCount(0)
  await field.press('ArrowDown')
  await expect(cards).toHaveCount(2)
  await expect(field).toHaveValue('甲乙')
  await field.press('Meta+ArrowUp')
  await expect(field).toHaveValue('甲乙')
  await field.press('Enter')
  await expect
    .poll(() => page.evaluate(() => (window as any).inputs.find((v: any) => v.op === 'send')?.text))
    .toBe('甲' + long + long + '第二段乙')
  await field.press('Meta+z')
  await expect(field).toHaveValue('')
})
test('only folded text survives new project draft reload and first launch', async ({ page }) => {
  await mockIpc(page)
  await page.goto('/')
  await page.locator('.welcome-add').click()
  await page.locator('.quick-host:enabled').first().click()
  await leaveSettings(page)
  await page.locator('.nav-actions > button').first().click()
  const f = page.locator('.new-chat textarea')
  await f.focus()
  await paste(f, long)
  await expect(page.locator('.pt-paste')).toHaveCount(1)
  await page.waitForTimeout(480)
  await page.reload()
  await expect(page.locator('.pt-paste')).toHaveCount(1)
  await f.press('Enter')
  await expect
    .poll(() => page.evaluate(() => (window as any).inputs?.find((v: any) => v.op === 'send')?.text))
    .toBe(long)
})
test('message rail jump, bookmark, wheel, scoped preview and latest', async ({ page }) => {
  await open(page)
  await page.evaluate(() => {
    // User-message navigation also shares the active appearance.
    for (let i = 0; i < 84; i++) {
      const w = window as any
      for (const [id, kind, text] of [
        ['q', 'userMessage', '第 ' + i + ' 次核对连接与消息记录，检查是否还需调整'],
        [
          'a',
          'agentMessage',
          '已检查项目的工作区设置、消息记录和设备状态。当前任务正常，等待下一条输入。',
        ],
        ['e', 'turnEnd', ''],
      ])
        w.emitChat({ type: 'item', turnId: 't' + i, id: id + i, kind, text, status: 'completed' })
    }
  })
  const nav = page.getByRole('slider', { name: '定位用户消息' })
  const log = page.locator('.thread-main .thread-log')
  await expect(nav).toHaveAttribute('aria-valuemax', '84')
  await nav.hover()
  await expect(page.locator('.pt-nav-card')).toContainText('已检查项目')
  const contrast = async () => {
    const metrics = await page
      .locator('.thread-question')
      .last()
      .evaluate((q) => {
        const ctx = document.createElement('canvas').getContext('2d')!
        const luminance = (value: string) => {
          ctx.fillStyle = value
          ctx.fillRect(0, 0, 1, 1)
          const [r, g, b] = Array.from(ctx.getImageData(0, 0, 1, 1).data)
            .map((n) => n / 255)
            .map((c) => (c <= 0.04045 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4))
          return 0.2126 * r + 0.7152 * g + 0.0722 * b
        }
        const bg = luminance(getComputedStyle(document.documentElement).getPropertyValue('--bg'))
        const surface = luminance(getComputedStyle(q).backgroundColor)
        const fg = luminance(getComputedStyle(q).color)
        return {
          theme: document.documentElement.dataset.theme,
          fill: getComputedStyle(q).backgroundColor,
          ink: getComputedStyle(q).color,
          contrast: (Math.max(surface, fg) + 0.05) / (Math.min(surface, fg) + 0.05),
          difference: Math.abs(bg - surface),
        }
      })
    console.log('bubble', JSON.stringify(metrics))
    expect(metrics.contrast).toBeGreaterThanOrEqual(4.5)
    expect(metrics.difference).toBeLessThan(0.2)
    if (metrics.theme === 'gpt-light')
      expect(metrics).toMatchObject({ fill: 'rgb(232, 243, 254)', ink: 'rgb(12, 39, 74)' })
    if (metrics.theme === 'gpt-dark')
      expect(metrics).toMatchObject({ fill: 'rgb(23, 62, 118)', ink: 'rgb(246, 250, 254)' })
  }
  await contrast()
  await shot(page, 'history-nebula')
  for (const [name, tag] of [
    ['晨雾', 'dawn'],
    ['潮汐', 'ocean'],
    ['深色', 'gpt-dark'],
    ['浅色', 'gpt-light'],
  ]) {
    await theme(page, name)
    await expect(page.locator('html')).toHaveAttribute('data-theme', tag)
    await nav.hover()
    await expect(page.locator('.pt-nav-card')).toBeVisible()
    await contrast()
    await shot(page, 'history-' + tag)
  }
  await page.getByLabel('收藏消息', { exact: true }).click()
  await expect(page.getByLabel('取消收藏消息')).toBeVisible()
  const saved = await page.locator('.pt-nav-card strong').innerText()
  await page.locator('.pt-nav-preview').click()
  await expect(page.getByLabel('回到最新消息')).toBeVisible()
  const target = page.locator('.pt-user').filter({ hasText: saved })
  await expect
    .poll(async () => Math.abs((await target.boundingBox())!.y - (await log.boundingBox())!.y))
    .toBeLessThan(14)
  const before = await log.evaluate((el) => el.scrollTop)
  await nav.hover()
  await page.mouse.wheel(0, 320)
  await expect.poll(() => log.evaluate((el) => el.scrollTop)).toBeGreaterThan(before + 20)
  await page.getByLabel('回到最新消息').click()
  await expect(page.getByLabel('回到最新消息')).toHaveCount(0)
  const stored = await page.evaluate(() =>
    JSON.stringify(Object.entries(localStorage).filter(([k]) => k.startsWith('panetide.chat-view.'))),
  )
  expect(stored).toContain('marks')
  expect(stored).not.toContain('检查项目')
})
const sample = [
  '[打开文献与算例文件夹](/home/dev/文献与算例/)',
  '[查看算例设计及文献阅读工作单](file:///home/dev/工作%20单.md)',
  '---',
  '## 一、首先看看同行的计算论文是怎么做的',
  '这次优先选取核工程领域主流期刊，包括 *Nuclear Technology*、*Nuclear Engineering and Design*、*Annals of Nuclear Energy*，以及氢运输领域的 *International Journal of Hydrogen Energy*。',
  '选择依据是主题相关性和全文可核查程度。',
  '### 1. SAM 系统程序的氚输运模块开发——最值得参考',
  '**Species Transport Framework Development in SAM for System-Level Tritium Source Term Analysis**  \n**SAM 中面向系统级氚源项分析的组分输运框架开发**',
  '| 项目 | 信息 |\n| --- | --- |\n| 作者 | Travis Mui, Rui Hu, Quan Zhou, Thanh Hua, Ling Zou |\n| 单位 | 美国国家实验室、Kairos Power |\n| 期刊 | Nuclear Technology |\n| 年份 | 2025 |\n| 相关程度 | ★★★★★ |\n| DOI | 10.1080/00295450.2025.2503681 |',
  '[下载论文全文（已保存至本地）](/home/dev/paper.pdf#L3)',
  '这篇文章建议你优先读，因为它和你目前做的事情非常接近。',
].join('\n\n')
test('reference typography, DOI, on-demand remote links and no implicit image reads', async ({
  page,
}) => {
  await page.setViewportSize({ width: 1340, height: 1080 })
  await open(page)
  await theme(page)
  await page.evaluate(() =>
    Object.defineProperty(navigator, 'clipboard', {
      value: {
        writeText: async (s: string) => {
          ;(window as any).copied = s
        },
      },
    }),
  )
  await emit(page, { type: 'item', kind: 'agentMessage', id: 'a', text: sample, turnId: 'read' })
  const a = page.locator('.pt-turn article')
  const link = a.getByRole('link', { name: '10.1080/00295450.2025.2503681' })
  await expect(link).toBeVisible()
  await page.mouse.move(10, 300)
  const width = await a
    .locator('table')
    .evaluate((el) => [
      el.clientWidth,
      el.parentElement!.clientWidth,
      el.querySelector('th')!.clientWidth,
    ])
  expect(width[0]).toBe(width[1])
  expect(width[2] / width[0]).toBeCloseTo(1 / 3, 1)
  await expect(link).toHaveCSS('color', 'rgb(1, 105, 204)')
  await shot(page, 'article')
  await theme(page, '深色')
  await expect(link).toHaveCSS('color', 'rgb(102, 181, 255)')
  await shot(page, 'article-dark')
  await link.click()
  expect(await page.evaluate(() => (window as any).openedWebLink)).toBe(
    'https://doi.org/10.1080/00295450.2025.2503681',
  )
  await emit(page, {
    type: 'item',
    kind: 'agentMessage',
    id: 'folder-test',
    turnId: 'read',
    text: '[远程文件夹](/home/dev/Documents/)',
  })
  await page.getByText('远程文件夹', { exact: true }).click()
  await expect(page.locator('.folder-picker')).toBeVisible()
  expect(await page.evaluate(() => (window as any).copied)).toBeUndefined()
  await page.keyboard.press('Escape')
  const doc = a.getByText('查看算例设计及文献阅读工作单')
  await doc.hover()
  await expect(page.locator('.pt-file-hint')).toContainText('/home/dev/工作 单.md')
  expect(await page.evaluate(() => (window as any).documentCalls ?? [])).toHaveLength(0)
  await doc.click()
  await expect(page.locator('.document-preview pre')).toHaveText('preview-only')
  await page.getByRole('button', { name: '关闭预览' }).click()
  await doc.click({ button: 'right' })
  await page.getByRole('menuitem', { name: '复制路径' }).click()
  await expect(a.getByText('已复制')).toBeVisible()
  expect(await page.evaluate(() => (window as any).copied)).toBe('/home/dev/工作 单.md')
  await a.locator('table').hover()
  await page.getByLabel('复制表格').click()
  expect(await page.evaluate(() => (window as any).copied)).toContain('项目\t信息\n作者\tTravis Mui')
  await emit(page, {
    type: 'item',
    kind: 'agentMessage',
    id: 'b',
    text: '![仅展示图片名称](https://invalid.example/not-requested.jpg) [无效](javascript:alert) [图片](/tmp/x.png) [文件](/tmp/x.bin)',
    turnId: 'read',
  })
  await expect(page.locator('.pt-turn img')).toHaveCount(0)
  await expect(page.locator('.pt-turn a')).toHaveCount(2)
  expect(await page.evaluate(() => (window as any).documentCalls)).toHaveLength(1)
  await page
    .locator('.pt-path')
    .filter({ hasText: /^图片$/ })
    .click()
  await expect(page.getByRole('dialog').locator('img')).toBeVisible()
  await page.keyboard.press('Escape')
  await expect(page.getByRole('dialog')).toHaveCount(0)
  await page.locator('.pt-path').last().click()
  await expect(page.locator('.document-preview')).toContainText('请下载到本机查看')
  expect(await page.evaluate(() => (window as any).documentCalls.map((x: any) => x.action))).toEqual([
    'read',
    'image',
    'stat',
  ])
  await page.keyboard.press('Escape')
  await page.setViewportSize({ width: 760, height: 640 })
  expect(await a.first().evaluate((el) => el.scrollWidth - el.clientWidth)).toBeLessThan(2)
})
test('local program document clicks bind to the originating chat; errors stay near the link', async ({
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
  await open(page, false, true)
  await emit(page, {
    type: 'item',
    kind: 'agentMessage',
    id: 'a',
    text: '[资料](./docs/report.pdf) [截图](file:///tmp/test.png)',
    turnId: 'read',
  })
  const calls = () => page.evaluate(() => (window as any).documentCalls ?? [])
  await expect(page.locator('.pt-path')).toHaveCount(2)
  expect(await calls()).toHaveLength(0)
  await page.locator('.pt-path').last().click()
  await expect.poll(calls).toHaveLength(1)
  expect((await calls())[0]).toMatchObject({ action: 'preview', path: '/tmp/test.png' })
  await page.evaluate(() => {
    ;(window as any).fileError = '文件不存在或没有访问权限'
  })
  await page.locator('.pt-path').first().click()
  await expect(page.locator('article .pt-link-error')).toHaveText('文件不存在或没有访问权限')
  expect((await calls())[1]).toMatchObject({ action: 'open', path: './docs/report.pdf' })
})
test('worker replies require a verified target and cannot clear the parent draft', async ({ page }) => {
  const input = await open(page)
  await input.fill('主聊天草稿')
  const summary = {
    type: 'summary',
    id: 'worker01',
    name: 'Orion',
    status: 'active',
    entries: [
      { id: 'ask', kind: 'userMessage', text: '查看链接展示' },
      { id: 'work', kind: 'agentMessage', text: '正在比较两套显示方式。' },
    ],
  }
  await emit(page, summary)
  const field = page.locator('.thread-companion textarea')
  await expect(field).toHaveCount(0)
  await page.evaluate(() => {
    ;(window as any).onInput = (m: any) => m.op === 'guideWorker'
  })
  await emit(page, { ...summary, guide: 'current-5' })
  await field.fill('请检查浅色主题')
  await shot(page, 'worker')
  await field.press('Enter')
  const guide = () =>
    page.evaluate(() => (window as any).inputs.find((v: any) => v.op === 'guideWorker'))
  await expect
    .poll(guide)
    .toMatchObject({ id: 'worker01', expectedTurnId: 'current-5', text: '请检查浅色主题' })
  const id = (await guide()).requestId
  await emit(page, { type: 'workerReceipt', requestId: id, id: 'other' })
  await expect(field).toHaveValue('请检查浅色主题')
  await emit(page, { type: 'workerReceipt', requestId: id, id: 'worker01' })
  await expect(field).toHaveValue('')
  await expect(input).toHaveValue('主聊天草稿')
  await expect(page.locator('.thread-companion .thread-question').last()).toHaveText('请检查浅色主题')
  await emit(page, {
    type: 'workerItem',
    worker: { id: 'worker01', name: 'Orion', busy: true },
    entry: {
      type: 'item',
      id: 'echo',
      requestId: id,
      turnId: 'actual',
      kind: 'userMessage',
      text: '请检查浅色主题',
    },
  })
  await expect(
    page.locator('.thread-companion .thread-question').filter({ hasText: '请检查浅色主题' }),
  ).toHaveCount(1)
})
test('ACP progress, approval pause and automatic queue with no unsupported controls', async ({
  page,
}) => {
  await page.addInitScript(() => {
    ;(window as any).agents = [
      { kind: 'opencode', name: 'OpenCode', version: '2.6.7', path: '/opt/opencode', problem: '' },
    ]
  })
  const f = await open(page)
  await expect(f).toHaveAttribute('placeholder', '询问 OpenCode')
  await emit(
    page,
    { type: 'working' },
    {
      type: 'item',
      id: 'tool',
      kind: 'mcpToolCall',
      title: '查询依赖版本',
      text: 'packages',
      status: 'inProgress',
      action: 'search',
    },
  )
  await expect(page.locator('.pt-shine')).toHaveText('查询依赖版本')
  await f.fill('继续分析')
  await expect(page.locator('[data-hint="任务结束后发送"]')).toHaveCount(1)
  await f.press('Enter')
  await expect(page.locator('.pt-letter')).toContainText('继续分析')
  await expect(page.locator('.permission-button,.mode-button,.thread-open-side')).toHaveCount(0)
  await f.fill('先保留')
  await emit(page, {
    type: 'approval',
    id: 11,
    blocking: true,
    title: '修改文件',
    text: 'src/main.ts',
    diff: '- let count = 0\n+ let count = 1',
    choices: [{ index: 0, allow: false, label: '拒绝一次' }],
  })
  await expect(page.locator('.thread-approval')).toBeVisible()
  await f.press('Enter')
  await expect(f).toHaveValue('先保留')
  await page.locator('.pt-approval-diff summary').filter({ hasText: '查看更改' }).click()
  await expect(page.locator('.pt-approval-diff pre')).toContainText('let count = 1')
  await shot(page, 'queue-acp')
  await page.evaluate(() => {
    ;(window as any).onInput = (m: any) => m.op === 'send'
  })
  await emit(page, { type: 'resolved', id: 11 }, { type: 'done', status: 'completed' })
  await expect
    .poll(() =>
      page.evaluate(() =>
        (window as any).inputs.filter((v: any) => v.op === 'send').map((v: any) => [v.text, !!v.steer]),
      ),
    )
    .toEqual([['继续分析', false]])
})
test('five appearances, split width, reduced motion and wallpaper preserve both editors', async ({
  page,
}) => {
  const main = await open(page)
  await page.setViewportSize({ width: 1150, height: 805 })
  await emit(
    page,
    ...prior,
    {
      type: 'item',
      id: 'a',
      turnId: 'one',
      kind: 'agentMessage',
      text: '## 项目记录\n\n[分析结果](./report.pdf)\n\n| 检查项 | 状态 |\n| --- | --- |\n| 工作区 | 已连接 |\n| 消息记录 | 正常 |',
    },
    { type: 'working', turnId: 'next' },
    { type: 'thinking', id: 's', turnId: 'next', text: 'Reviewing project files' },
  )
  await main.fill('继续核对')
  await page.getByLabel('对话面板', { exact: true }).click()
  await page.getByRole('button', { name: '新建侧边聊天' }).click()
  const other = page.locator('.thread-companion textarea')
  await other.focus()
  await paste(other, long)
  for (const [i, value] of ['星云', '晨雾', '潮汐', '浅色', '深色'].entries()) {
    await page.getByRole('button', { name: '外观设置', exact: true }).first().click()
    await page.getByText(value, { exact: true }).first().click()
    if (i === 1)
      await page.locator('.backgrounds input[type=file]').setInputFiles('src-tauri/icons/icon.png')
    if (i === 3) await page.getByRole('button', { name: '纯色', exact: true }).click()
    await page.keyboard.press('Escape')
    await expect(main).toBeVisible()
    await expect(main).toHaveValue('继续核对')
    await expect(page.locator('.thread-companion .pt-paste')).toBeVisible()
    await expect(page.locator('.pt-shine')).toHaveCount(1)
    const shimmer = page.locator('.pt-shine')
    await expect
      .poll(() =>
        shimmer.evaluate((el) => {
          const css = getComputedStyle(el, '::after')
          return [
            css.animationDuration,
            css.animationName,
            (css.maskImage + ' ' + css.backgroundImage).includes('linear-gradient'),
          ]
        }),
      )
      .toEqual(['3s', 'pt-shimmer', true])
    await page.mouse.move(5, 5)
    if (value === '浅色' || value === '深色') {
      const light = value === '浅色'
      await expect(page.locator('html')).toHaveCSS(
        'background-color',
        light ? 'rgb(255, 255, 255)' : 'rgb(24, 24, 24)',
      )
      await expect(page.locator('.rail')).toHaveCSS(
        'background-color',
        light ? 'rgb(251, 251, 251)' : 'rgb(23, 23, 23)',
      )
      await expect(page.locator('.pt-turn article').first()).toHaveCSS(
        'color',
        light ? 'rgb(26, 28, 31)' : 'rgb(223, 223, 223)',
      )
      for (const pane of ['.thread-main', '.thread-companion'])
        await expect(page.locator(pane + ' .thread-editor')).toHaveCSS(
          'background-color',
          light ? 'rgb(255, 255, 255)' : 'rgb(40, 40, 40)',
        )
    }
    await shot(page, 'appearance-' + i)
    expect(
      await page
        .locator('.pt-toolbar,.pane-bar,.pt-reading,.thread-editor,.thread-foot')
        .evaluateAll((rows) =>
          rows
            .filter((r) => r.clientWidth > 0 && r.scrollWidth > r.clientWidth + 1)
            .map((r) => r.className),
        ),
    ).toEqual([])
  }
  await theme(page, '星云')
  await expect(page.locator('.thread-question').first()).toHaveCSS('color', 'rgb(242, 243, 249)')
  await page.emulateMedia({ reducedMotion: 'reduce' })
  await expect(page.locator('.pt-shine')).toHaveCSS('animation-name', 'none')
  await expect
    .poll(() =>
      page.locator('.pt-shine').evaluate((el) => getComputedStyle(el, '::after').animationName),
    )
    .toBe('none')
})

test('GPT colors apply to folded text, regular messages and code in the same turn', async ({ page }) => {
  await page.setViewportSize({ width: 1280, height: 936 })
  await open(page)
  const text = [
    '## 查看设备',
    '在 PaneTide 创建的对话里运行以下命令，可以看到当前能访问的设备。',
    '```sh\npt list\n```',
    '### 选择工作位置',
    '| 位置 | 适合的任务 |\n| --- | --- |\n| 本机 | 处理电脑上的文档和图片 |\n| 服务器 | 运行项目里的构建和测试 |',
    '设备名称和连接状态可以在 **设备管理** 里核对。详细用法见 [项目说明](./README.md)。',
  ].join('\n\n')
  await emit(
    page,
    { type: 'item', kind: 'userMessage', id: 'paste', turnId: 'info', text: long },
    {
      type: 'item',
      kind: 'userMessage',
      id: 'q1',
      turnId: 'info',
      text: '怎么查看当前可用的设备？顺便说说本机和服务器分别适合做什么。',
    },
    { type: 'item', kind: 'agentMessage', id: 'a1', turnId: 'info', text },
    { type: 'item', kind: 'turnEnd', id: 'e1', turnId: 'info', status: 'completed' },
  )
  const card = page.locator('.pt-user .pt-paste'),
    question = page.locator('.thread-question')
  const code = page.locator('.pt-code')
  await expect(card).toBeVisible()
  for (const dark of [false, true]) {
    await theme(page, dark ? '深色' : '浅色')
    await page.mouse.move(5, 5)
    await expect(code).toHaveCSS('background-color', dark ? 'rgb(36, 36, 36)' : 'rgb(247, 247, 247)')
    for (const prop of ['background-color', 'color']) {
      await expect(card).toHaveCSS(
        prop,
        await question.evaluate((q, k) => getComputedStyle(q).getPropertyValue(k), prop),
      )
    }
    await shot(page, dark ? 'desktop-dark' : 'desktop-light')
  }
})

test('foreground suggestions are optional, once per turn, dismissible and isolated from side chats', async ({
  page,
}) => {
  const field = await open(page)
  await field.focus()
  const proposals = () =>
    page.evaluate(() =>
      ((window as any).inputs || []).filter((m: any) => m.op === 'predict').map((m: any) => m.turnId),
    )
  const complete = async (turnId: string, target?: string) => {
    await page.evaluate(
      ({ turnId, target }) => {
        const w = window as any
        const side = target ? { target, side: true } : {}
        const emit = (event: any) => w.emitChat({ ...event, ...side })
        emit({
          type: 'loaded',
          capabilities: { prediction: true, files: true, images: true, steer: true, sideChat: !target },
          config: {
            model: 'gpt-6.3-astra',
            effort: 'medium',
            profiles: ['read', 'workspace', 'full'],
            access: 'read',
            mode: 'default',
            modes: [
              { label: 'Default', value: 'default' },
              { label: 'Plan', value: 'plan' },
            ],
          },
        })
        emit({ type: 'working', turnId })
        emit({ type: 'item', turnId, id: 'a' + turnId, kind: 'agentMessage', text: '项目配置已更新。' })
        emit({ type: 'done', turnId, status: 'completed' })
      },
      { turnId, target },
    )
  }
  await complete('first')
  await expect.poll(proposals).toEqual(['first'])
  await emit(page, { type: 'prediction', turnId: 'first', text: '核对一下运行结果' })
  await expect(field).toHaveAttribute('placeholder', '核对一下运行结果')
  await expect(field).toHaveValue('')
  await shot(page, 'prediction')
  await field.press('Escape')
  await expect(field).not.toHaveAttribute('placeholder', '核对一下运行结果')
  await complete('second')
  await expect.poll(proposals).toEqual(['first', 'second'])
  await field.fill('保留已有草稿')
  await expect
    .poll(() =>
      page.evaluate(() =>
        (window as any).inputs.some((e: any) => e.op === 'cancelPrediction' && e.turnId === 'second'),
      ),
    )
    .toBeTruthy()
  await emit(page, { type: 'prediction', turnId: 'second', text: '迟到的回复' })
  await complete('with-draft')
  await field.clear()
  await expect(field).not.toHaveAttribute('placeholder', '迟到的回复')
  await page.getByRole('button', { name: '外观设置', exact: true }).first().click()
  await complete('hidden')
  await page.keyboard.press('Escape')
  await expect(field).toBeVisible()
  await field.focus()
  await complete('third')
  await expect.poll(proposals).toEqual(['first', 'second', 'third'])
  await emit(page, { type: 'prediction', turnId: 'third', text: '继续核对' })
  await field.press('Tab')
  await expect(field).toHaveValue('继续核对')
  await page.getByLabel('对话面板', { exact: true }).click()
  await page.getByRole('button', { name: '新建侧边聊天' }).click()
  const side = page.locator('.thread-companion textarea')
  await side.fill('独立问题')
  await side.press('Enter')
  await expect(page.locator('.thread-companion')).toContainText('这条回复只出现在当前侧聊中。')
  await expect(side).toHaveValue('')
  await side.focus()
  await complete('fourth', 's1')
  await expect.poll(proposals).toEqual(['first', 'second', 'third', 'fourth'])
  await emit(page, { type: 'prediction', turnId: 'fourth', side: true, target: 's1', text: '继续侧聊' })
  await expect(side).toHaveAttribute('placeholder', '继续侧聊')
  await expect(field).toHaveValue('继续核对')
  await side.press('Space')
  await expect(side).toHaveValue('继续侧聊')
})

test('edit a sent turn in place, preserving the separate draft and waiting for native confirmation', async ({
  page,
}) => {
  const field = await open(page)
  await field.fill('底部草稿，保留')
  await emit(
    page,
    { type: 'loaded', capabilities: { edit: true, fork: true } },
    { ...prior[0], editable: true, sentAt: Date.now() },
    ...prior.slice(1),
    {
      type: 'item',
      kind: 'userMessage',
      id: 'q2',
      turnId: 'two',
      text: '第二个问题',
      editable: true,
      sentAt: Date.now(),
    },
    {
      type: 'item',
      kind: 'userMessage',
      id: 'steer',
      turnId: 'two',
      text: '中途补充',
      editable: true,
      sentAt: Date.now(),
    },
    { type: 'item', kind: 'agentMessage', id: 'a2', turnId: 'two', text: '第二个答案' },
    { type: 'item', kind: 'turnEnd', id: 'end2', turnId: 'two', status: 'completed' },
  )
  const user = page.locator('.pt-user').first()
  await expect(page.locator('.pt-user [aria-label="编辑消息"]')).toHaveCount(2)
  await user.hover()
  await expect(user.locator('time')).toHaveText(/\d\d:\d\d/)
  await shot(page, 'edit-actions')
  const pencil = user.getByLabel('编辑消息')
  await pencil.click()
  const input = page.getByLabel('编辑已发送消息')
  await expect(input).toBeFocused()
  await expect(input).toHaveValue('检查当前项目的连接状态')
  const submit = page.locator('.pt-revision').getByText('发送', { exact: true })
  await expect(submit).toBeDisabled()
  await input.fill('不应保留')
  await input.press('Escape')
  await expect(input).toHaveCount(0)
  await pencil.click()
  await input.fill('检查当前项目的连接状态和配置')
  await shot(page, 'edit-input')
  await submit.click()
  const dialog = page.getByRole('dialog')
  await expect(dialog).toContainText('文件更改不会撤销')
  await shot(page, 'edit-confirm')
  await dialog.getByText('取消').click()
  await expect(input).toHaveValue('检查当前项目的连接状态和配置')
  await submit.click()
  await dialog.getByText('编辑并发送').click()
  const request = async () =>
    page.evaluate(() => (window as any).inputs.find((m: any) => m.op === 'edit'))
  await expect
    .poll(request)
    .toMatchObject({ confirmed: true, beforeTurnId: 'one', itemId: 'q', expectedHead: 'two' })
  await expect(page.getByText('第二个答案')).toBeVisible()
  const { requestId } = await request()
  await emit(
    page,
    { type: 'reverted', turnId: 'one', requestId },
    { type: 'working', turnId: 'new' },
    {
      type: 'item',
      turnId: 'new',
      id: 'edited',
      kind: 'userMessage',
      requestId,
      text: '检查当前项目的连接状态和配置',
    },
    { type: 'accepted', turnId: 'new', requestId },
  )
  await expect(page.getByText('第二个答案')).toHaveCount(0)
  await expect(page.locator('.pt-user')).toHaveCount(1)
  await expect(field).toHaveValue('底部草稿，保留')
  await expect(page.locator('.thread-send')).toHaveAttribute('aria-label', '发送')
  await field.fill('')
  await expect(page.locator('.thread-send')).toHaveAttribute('aria-label', '停止')
  await page.locator('.thread-send').click()
  await expect(page.locator('.thread-send')).toBeDisabled()
  await emit(page, { type: 'done', turnId: 'new', status: 'interrupted' })
  await expect(page.locator('.thread-send')).toHaveAttribute('aria-label', '发送')
})

test('an edit rejection keeps the original history and a failed restart keeps the new text', async ({
  page,
}) => {
  const field = await open(page)
  await field.fill('保留的草稿')
  await emit(
    page,
    { type: 'loaded', capabilities: { edit: true } },
    { ...prior[0], editable: true },
    ...prior.slice(1),
  )
  await page.evaluate(() => {
    const w = window as any
    w.onInput = (msg: any, emit: any) => {
      if (msg.op === 'edit') {
        if (w.didEdit) emit({ type: 'reverted', turnId: msg.beforeTurnId, requestId: msg.requestId })
        emit({
          type: 'notice',
          op: 'edit',
          requestId: msg.requestId,
          uncertain: !!w.didEdit,
          message: w.didEdit ? '重新发送未确认' : '请重新确认',
        })
        w.didEdit = true
        return true
      }
    }
  })
  await page.locator('.pt-user').click({ button: 'right' })
  await page.getByRole('menuitem', { name: '编辑消息' }).click()
  const input = page.getByLabel('编辑已发送消息')
  await input.fill('修改后的内容')
  await input.press('Enter')
  await expect(page.getByRole('alert')).toContainText('请重新确认')
  await expect(input).toHaveValue('修改后的内容')
  await expect(page.locator('.pt-response')).toContainText('连接正常')
  await input.press('Enter')
  await expect(page.locator('.pt-letter')).toContainText('修改后的内容')
  await expect(field).toHaveValue('保留的草稿')
  await expect(page.locator('.pt-response')).toHaveCount(0)
})

test('latest turn with guidance confirms all affected inputs and keeps new attachments on upload failure', async ({
  page,
}) => {
  const base = await open(page)
  await base.fill('这份底部草稿不可改写')
  await emit(
    page,
    { type: 'loaded', capabilities: { edit: true, images: true, files: true } },
    { ...prior[0], editable: true },
    { type: 'item', kind: 'userMessage', id: 'mid', turnId: 'one', text: '追问', editable: true },
    ...prior.slice(1),
  )
  await expect(page.getByLabel('编辑消息')).toHaveCount(1)
  await page.getByLabel('编辑消息').click()
  const edit = page.locator('.pt-revision')
  const submit = edit.getByRole('button', { name: '发送', exact: true })
  await edit.locator('input').setInputFiles({
    name: 'context.txt',
    mimeType: 'text/plain',
    buffer: Buffer.from('New attachment'),
  })
  await expect(edit).toContainText('context.txt')
  await page.evaluate(() => {
    ;(window as any).uploadFailure = '上传失败，请重新选择'
  })
  await submit.click()
  await expect(page.getByRole('dialog')).toContainText('后续消息')
  await page.getByText('编辑并发送').click()
  await expect(edit.getByRole('alert')).toContainText('上传失败')
  await expect(edit).toContainText('context.txt')
  await expect(page.getByText('追问', { exact: true })).toBeVisible()
  const op = () => page.evaluate(() => (window as any).inputs.filter((x: any) => x.op === 'edit'))
  expect(await op()).toEqual([])
  await page.evaluate(() => {
    ;(window as any).uploadFailure = undefined
  })
  await submit.click()
  await page.getByText('编辑并发送').click()
  await expect
    .poll(op)
    .toMatchObject([
      { confirmed: true, files: [{ image: false, path: expect.stringMatching(/context.txt$/) }] },
    ])
  await expect(base).toHaveValue('这份底部草稿不可改写')
})

test('a side editor has independent controls across themes and steers only its own task', async ({
  page,
}) => {
  const main = await open(page)
  await main.fill('主对话草稿')
  await emit(page, ...prior)
  await page.getByLabel('对话面板', { exact: true }).click()
  await page.getByRole('button', { name: '新建侧边聊天' }).click()
  const pane = page.locator('.thread-companion')
  const side = pane.locator('.thread-editor textarea')
  await side.fill('侧聊问题')
  await side.press('Enter')
  await expect(pane).toContainText('这条回复只出现在当前侧聊中。')
  const mark = { side: true, target: 's1' }
  await emit(
    page,
    { type: 'loaded', ...mark, capabilities: { edit: true, files: true, images: true, steer: true } },
    ...prior.map((x) => ({ ...x, ...mark, editable: true })),
  )
  await pane.getByLabel('编辑消息').click()
  const edit = pane.locator('.pt-revision')
  const input = edit.locator('textarea')
  await input.fill('把这段内容重新整理为清单，顺便标出仍需核对的项目。')
  await edit.locator('input').setInputFiles({
    name: 'notes.txt',
    mimeType: 'text/plain',
    buffer: Buffer.from('annotation'),
  })
  for (const [name, themeId] of [
    ['浅色', 'gpt-light'],
    ['深色', 'gpt-dark'],
    ['晨雾', 'dawn'],
    ['星云', 'nebula'],
    ['潮汐', 'ocean'],
  ]) {
    await theme(page, name)
    await expect(page.locator('html')).toHaveAttribute('data-theme', themeId)
    await expect(input).toHaveValue(/清单/)
    await edit.scrollIntoViewIfNeeded()
    await expect(edit.getByLabel('移除 notes.txt')).toBeVisible()
    expect(await edit.evaluate((e) => e.scrollWidth - e.clientWidth)).toBeLessThan(2)
    await shot(page, 'side-edit-' + themeId)
  }
  await edit.getByLabel('移除 notes.txt').click()
  await input.press('Enter')
  const request = () => page.evaluate(() => (window as any).inputs.find((x: any) => x.op === 'edit'))
  await expect.poll(request).toMatchObject({ ...mark, confirmed: false, files: [] })
  const { requestId } = await request()
  await emit(
    page,
    { ...mark, type: 'reverted', turnId: 'one', requestId },
    {
      ...mark,
      type: 'item',
      id: 'sent',
      requestId,
      kind: 'userMessage',
      turnId: 'side-turn',
      text: '独立修改',
    },
    { ...mark, type: 'working', turnId: 'side-turn' },
    { ...mark, type: 'accepted', requestId, turnId: 'side-turn' },
  )
  const button = pane.locator('.thread-send')
  await expect(button).toHaveAttribute('aria-label', '停止侧聊')
  await side.fill('引导继续')
  await expect(button).toHaveAttribute('aria-label', '发送侧聊')
  await button.click()
  await expect
    .poll(() => page.evaluate(() => (window as any).inputs.find((x: any) => x.steer)))
    .toMatchObject({ ...mark, expectedTurnId: 'side-turn', text: '引导继续' })
  await expect(main).toHaveValue('主对话草稿')
  await expect(page.locator('.thread-main .pt-response')).toContainText('连接正常')
})

test('the reply baseline is identical on first submit, reasoning, and reconnect', async ({ page }) => {
  await mockIpc(page)
  await page.goto('/')
  await page.locator('.welcome-add').click()
  await page.locator('.quick-host:enabled').first().click()
  await leaveSettings(page)
  await page.locator('.choose-agent').click()
  await page.locator('.agent-options [role=group] [role=menuitem]').last().click()
  await page.evaluate(() => {
    const w = window as any
    w.attachBarrier = new Promise((resolve) => (w.release = resolve))
    w.onInput = (p: any, emit: (row: object) => void) => {
      if (p.op !== 'send') return
      emit({ type: 'working', turnId: 'live' })
      emit({
        type: 'item',
        kind: 'userMessage',
        id: 'question',
        turnId: 'live',
        requestId: p.requestId,
        text: p.text,
      })
      emit({ type: 'accepted', requestId: p.requestId, turnId: 'live' })
      return true
    }
  })
  const input = page.locator('.new-chat textarea')
  await input.fill('核对当前工作区的文件。')
  await input.press('Enter')
  const status = page.locator('.thread-main .pt-work')
  await expect(status).toContainText('正在启动')
  await page.waitForTimeout(280)
  const rect = await status.boundingBox()
  await page.evaluate(() => (window as any).release())
  await expect(status).toContainText('正在思考')
  expect(await status.boundingBox()).toEqual(rect)
  await page.evaluate(() => {
    const w = window as any
    w.emitPane('panetide-transport', { channels: [w.lastChatChannel], attempt: 2 })
  })
  await expect(status).toContainText('正在重新连接')
  expect(await status.boundingBox()).toEqual(rect)
  await page.evaluate(() => {
    const w = window as any
    w.emitPane('panetide-transport', { channels: [w.lastChatChannel], attempt: 4 })
  })
  await expect(status).toContainText('连接中断')
  await status.getByLabel('详细信息').click()
  await expect(page.locator('.pt-session-detail')).toContainText('无法恢复 SSH 通道')
  await shot(page, 'recovery-detail')
})
test('completed changes combine by file and count only complete diff hunks', async ({ page }) => {
  await open(page)
  const row = (id: string, path: string, diff: string) => ({
    type: 'item',
    id,
    turnId: 'one',
    kind: 'fileChange',
    text: path,
    status: 'completed',
    changes: [{ path, diff }],
  })
  await emit(
    page,
    prior[0],
    row('1', 'src/main.ts', '@@ -1 +1,2 @@\n-old\n+new\n+next'),
    row('2', 'src/main.ts', '@@ -2 +2 @@\n-next\n+last'),
    row('3', 'src/ui.ts', '@@ -0,0 +1 @@\n+hello'),
    prior[1],
    prior[2],
  )
  const toggle = page.getByRole('button', { name: /已修改 2 个文件/ })
  await expect(toggle).toContainText('+4−2')
  await toggle.click()
  await expect(page.locator('.pt-change-row')).toHaveCount(2)
  await expect(page.locator('.pt-change-row').first()).toContainText('+3−2')
  await expect(page.locator('.pt-changes pre')).toHaveCount(3)
  await shot(page, 'changes')
})

test('expanded composer keeps selection and undo in the same field', async ({ page }) => {
  const field = await open(page)
  await field.fill('短消息')
  await expect(page.locator('[data-composer-expand-toggle]')).toHaveCount(0)
  const text = '核对本轮修改内容。\n'.repeat(16)
  await field.fill(text)
  await field.evaluate((el: HTMLTextAreaElement) => {
    ;(window as any).comp = el
    el.setSelectionRange(4, 12)
  })
  await page.getByLabel('放大编辑区').click()
  expect(
    await field.evaluate((el: HTMLTextAreaElement) => [
      el === (window as any).comp,
      el.selectionStart,
      el.selectionEnd,
    ]),
  ).toEqual([true, 4, 12])
  await expect.poll(async () => (await field.boundingBox())!.height).toBeGreaterThan(350)
  await field.press('a')
  await field.press('Meta+z')
  await expect(field).toHaveValue(text)
  await shot(page, 'editor-expanded')
  await field.press('Escape')
  await expect(page.getByLabel('放大编辑区')).toBeVisible()
  await page.getByLabel('放大编辑区').click()
  await field.press('Enter')
  await expect(page.locator('[data-composer-expanded]')).toHaveCount(0)
  await expect(field).toHaveValue('')
})
test('thread search limits matches to selected scopes', async ({ page }) => {
  const field = await open(page)
  const term = 'cache'
  const show = (id: string, kind: string, text: string) => ({
    id,
    type: 'item',
    turnId: 'one',
    kind,
    text,
    status: 'completed',
  })
  await emit(
    page,
    show('a', 'userMessage', '检查 cache 的读写'),
    show('b', 'commandExecution', 'ls cache'),
    show('c', 'fileChange', 'cache.py'),
    show('d', 'agentMessage', '执行完成\n\n~~~js\nuse(cache)\n~~~'),
    prior[2],
  )
  await field.press('Meta+f')
  await page.getByLabel('在对话中查找').fill(term)
  const filter = page.getByLabel('查找范围', { exact: true })
  const hit = page.locator('.pt-find small')
  await expect(hit).toHaveText('1 / 4')
  for (const [k, n] of Object.entries({
    我发送的: 1,
    工具: 2,
    'Agent 回复': 1,
    文件更改: 1,
    命令与代码: 2,
  })) {
    await filter.selectOption({ label: k })
    await expect(hit).toHaveText('1 / ' + n)
  }
  await shot(page, 'find-scope')
})

test('global operations switch focus, locate a hidden approval, mark unread and copy visible answers only', async ({
  page,
}) => {
  const main = await open(page)
  await main.fill('主聊天独立草稿')
  await emit(
    page,
    prior[0],
    {
      type: 'item',
      id: 'cmd',
      kind: 'commandExecution',
      text: 'ignored tool command',
      output: 'private',
      status: 'completed',
      turnId: 'one',
    },
    { ...prior[1], text: '内容\n\n~~~ts\nconst ok = 1\n~~~' },
    prior[2],
  )
  await page.evaluate(() =>
    Object.defineProperty(navigator, 'clipboard', {
      configurable: true,
      value: {
        writeText: async (value: string) => {
          ;(window as any).copied = value
        },
      },
    }),
  )
  const item = page.locator('.rail [data-chat]').filter({ hasText: '新对话' }).first()
  async function copy(label: string) {
    await item.click({ button: 'right' })
    await page.getByRole('menuitem', { name: label }).click()
  }
  const copied = () => page.evaluate(() => (window as any).copied)
  await copy('复制对话')
  await expect.poll(copied).toContain('## Codex')
  expect(await copied()).not.toContain('private')
  await item.click({ button: 'right' })
  await page.getByRole('menuitem', { name: '标记为未读' }).click()
  await expect(item.locator('.unread-dot')).toBeVisible()
  await item.click()
  await expect(item.locator('.unread-dot')).toHaveCount(0)
  const panel = page.getByLabel('对话面板', { exact: true })
  await panel.click()
  await page.getByRole('button', { name: '新建侧边聊天' }).click()
  const side = page.locator('.thread-companion textarea')
  await side.fill('测试侧聊')
  await side.press('Enter')
  await expect(page.locator('.thread-companion')).toContainText('只出现在当前侧聊')
  await side.fill('单独侧聊草稿')
  await side.press('Meta+Alt+1')
  await expect(main).toBeFocused()
  await main.press('Meta+Alt+2')
  await expect(side).toBeFocused()
  await copy('复制对话')
  await expect.poll(copied).toContain('## Codex')
  expect(await copied()).not.toContain('只出现在当前侧聊')
  const mark = { side: true, target: 's1', turnId: 's1turn' }
  await page.getByLabel('新建标签页', { exact: true }).click()
  await page.getByRole('menuitem', { name: '侧边聊天', exact: true }).click()
  await expect(side).toHaveValue('')
  await emit(page, { ...mark, type: 'working' }, { ...mark, type: 'done', status: 'completed' })
  await expect(page.locator('.pt-tab .pt-unread')).toBeVisible()
  await expect(panel).toHaveAttribute('data-unread', 'true')
  await emit(page, { ...mark, type: 'approval', id: 'q', title: '执行命令', text: 'pwd' })
  await expect(page.locator('.pt-tab .pt-waiting')).toBeVisible()
  await main.press('Meta+Shift+j')
  await expect(page.locator('.thread-companion .thread-approval')).toContainText('pwd')
  await expect(side).toHaveValue('单独侧聊草稿')
  await expect(main).toHaveValue('主聊天独立草稿')
  await expect(page.locator('.pt-tab .pt-unread')).toHaveCount(0)
})

test('app cards route by session, preserve a decoded frame, stop at handoff and collapse after completion', async ({
  page,
}) => {
  await open(page)
  await emit(
    page,
    { type: 'working', turnId: 'live' },
    {
      type: 'item',
      kind: 'userMessage',
      text: '请帮我核对页面上的最新版本',
      turnId: 'live',
      id: 'prompt',
    },
    {
      type: 'item',
      id: 'step1',
      kind: 'commandExecution',
      status: 'inProgress',
      text: "pt --title '检查发行说明' browser read",
      turnId: 'live',
    },
  )
  const card = page.locator('.pt-app-card')
  const frame = card.locator('.pt-live-frame img')
  await page.evaluate(() => {
    const w = window as any
    const source = document.createElement('canvas')
    source.width = 720
    source.height = 405
    const ctx = source.getContext('2d')!
    ctx.fillStyle = '#fafafe'
    ctx.fillRect(0, 0, 720, 405)
    ctx.fillStyle = '#1a2745'
    ctx.font = 'bold 26px system-ui'
    ctx.fillText('PaneTide   /   发行说明', 42, 58)
    ctx.fillStyle = '#24499d'
    ctx.fillRect(40, 98, 640, 122)
    ctx.fillStyle = '#fff'
    ctx.font = 'bold 40px system-ui'
    ctx.fillText('PaneTide 0.36', 78, 169)
    ctx.fillStyle = '#536288'
    ctx.font = '21px system-ui'
    ctx.fillText('聊天  ·  设备管理  ·  工作区', 44, 278)
    ctx.fillText('macOS   /   Apple Silicon', 44, 329)
    w.previewFrame = source.toDataURL('image/jpeg').split(',')[1]
    w.operation = (props: any) =>
      w.emitPane('panetide-control', {
        chatId: w.created.at(-1).id,
        channel: w.lastChatChannel,
        id: 'a',
        tool: 'browser_read',
        app: 'edge',
        device: '我的 Mac',
        target: 'example.org',
        title: '核对最新版本',
        state: 'finished',
        ...props,
      })
    w.operation({ channel: 'other', ticket: 'wrong' })
    w.operation({ chatId: 'other', ticket: 'other' })
    w.operation({ state: 'running' })
    w.operation({ ticket: 'first' })
  })
  await expect(card).toHaveCount(1)
  await expect(frame).toBeVisible()
  await expect(card.locator('.pt-ui-pointer')).toHaveCount(1)
  await expect(card).toContainText('核对最新版本')
  const src = await frame.getAttribute('src')
  await page.evaluate(() => {
    const w = window as any
    w.frameDelay = new Promise((r) => (w.nextFrame = r))
    w.operation({ id: 'b', ticket: 'second', tool: 'browser_click', title: '查看版本详情' })
  })
  await expect.poll(() => page.evaluate(() => (window as any).frameCalls)).toEqual(['first', 'second'])
  expect(await frame.getAttribute('src')).toBe(src)
  await page.evaluate(() => (window as any).nextFrame())
  await expect(frame).not.toHaveAttribute('src', src!)
  const title = card.locator('.pt-card-title strong')
  await expect(title).toHaveText('查看版本详情')
  // A sweep past the left edge must not erase the first half of the text.
  const covered = await title.evaluate((el) => {
    const a = el.getAnimations().find((v) => (v as CSSAnimation).animationName === 'pt-shimmer')
    if (!a) return getComputedStyle(el).color !== 'rgba(0, 0, 0, 0)'
    const time = a.currentTime
    a.pause()
    a.currentTime = 1700
    const style = getComputedStyle(el)
    const visible =
      parseFloat(style.backgroundPositionX) >= 0 || style.backgroundRepeat.startsWith('repeat')
    a.currentTime = time
    a.play()
    return visible
  })
  expect(covered).toBeTruthy()
  await shot(page, 'browser-card')
  await frame.click()
  await expect(page.locator('.image-viewer')).toBeVisible()
  await page.keyboard.press('Escape')
  await card.getByLabel('暂停预览').click()
  await page.evaluate(() => (window as any).operation({ id: 'c', ticket: 'paused' }))
  await expect(frame).toHaveCount(0)
  await expect(card).toContainText('已暂停预览')
  await page.evaluate(() => (window as any).operation({ state: 'handoff', id: 'd' }))
  await expect(card).toContainText('等待你接管')
  await card.getByText('前往浏览器').click()
  expect(await page.evaluate(() => (window as any).frontApp)).toBe('edge')
  await shot(page, 'browser-paused')
  await page.evaluate(() =>
    (window as any).operation({
      app: 'com.apple.TextEdit',
      target: '',
      id: 'x',
      tool: 'desktop_click',
      title: '检查文档标题',
      args: { x: '234', y: '98', window: '1.42' },
      ticket: 'document',
    }),
  )
  await expect(page.locator('.pt-app-card[data-kind=desktop] .pt-live-frame img')).toBeVisible()
  await shot(page, 'desktop-card')
  const details = page.locator('.pt-app-card[data-kind=desktop]')
  await details.locator('.pt-card-title').click()
  await expect(details.locator('pre')).toContainText('"window": "1.42"')
  await details.locator('.pt-card-title').click()
  // Returning from another app can deliver events in reverse order.
  await page.evaluate(() => {
    const run = (window as any).operation
    run({
      state: 'running',
      id: 'old',
      title: '检查文档',
      app: 'com.apple.TextEdit',
      tool: 'desktop_read',
    })
    run({ state: 'running', id: 'current', title: '查看更新说明' })
    run({
      state: 'finished',
      id: 'old',
      title: '检查文档',
      app: 'com.apple.TextEdit',
      tool: 'desktop_read',
      ticket: 'late',
    })
    run({ state: 'finished', id: 'current', title: '查看更新说明' })
  })
  await expect(page.locator('.pt-app-card:not([data-ended])')).toHaveCount(1)
  await expect(page.locator('.pt-app-card:not([data-ended])')).toHaveAttribute('data-kind', 'browser')
  await emit(page, {
    type: 'item',
    kind: 'commandExecution',
    id: 'after',
    turnId: 'live',
    text: 'git status',
    status: 'inProgress',
  })
  await expect(page.locator('.pt-app-card:not([data-ended])')).toHaveCount(0)
  await emit(
    page,
    { type: 'item', kind: 'agentMessage', text: '已核对版本和文档。', turnId: 'live', id: 'answer' },
    { type: 'item', kind: 'turnEnd', turnId: 'live', id: 'end', status: 'completed' },
    { type: 'done', turnId: 'live', status: 'completed' },
  )
  await expect(page.locator('.pt-app-thumb')).toHaveCount(1)
  await expect(frame).toHaveCount(0)
  expect(await page.evaluate(() => (window as any).frameCalls)).toEqual(['first', 'second', 'document'])
  await shot(page, 'browser-finished')
})

test('parallel commands hide idle thinking until fresh reasoning arrives', async ({ page }) => {
  await open(page)
  const turnId = 'parallel'
  const cmd = (id: string, status: string) => ({
    type: 'item',
    kind: 'commandExecution',
    turnId,
    id,
    text: 'npm ' + id,
    status,
  })
  const status = page.locator('.thread-main .pt-work')
  await emit(
    page,
    { type: 'working', turnId },
    { type: 'item', id: 'ask39', kind: 'userMessage', text: '检查设备', turnId },
  )
  await expect(status).toHaveText('正在思考')
  await emit(page, cmd('list', 'inProgress'), cmd('help', 'inProgress'), cmd('help', 'completed'))
  await expect(page.getByText('正在运行 2 条命令')).toBeVisible()
  await page.waitForTimeout(800)
  await expect(status).toHaveCount(0)
  await emit(page, { type: 'thinking', id: 'early', text: '并行检查', turnId })
  await expect(status).toHaveCount(0)
  await shot(page, 'parallel-command')
  await emit(page, cmd('list', 'completed'))
  await expect(page.getByText('已运行 2 条命令')).toBeVisible()
  await page.waitForTimeout(800)
  await expect(status).toHaveCount(0)
  await emit(page, { type: 'thinking', id: 'after', text: '整理结果', turnId })
  await expect(status).toHaveText('整理结果')
})
test('viewing does not transfer a lease, an explicit send waits for idle and transfers once', async ({
  page,
}) => {
  const field = await open(page)
  await field.fill('再发一条')
  await emit(page, ...prior, { type: 'lease', state: 'busy' })
  await expect(page.getByText('正在另一台设备上运行')).toBeVisible()
  await expect(field).toHaveValue('再发一条')
  await expect(page.getByText('接管', { exact: true })).toHaveCount(0)
  const count = (op: string) =>
    page.evaluate((op) => (window as any).inputs.filter((m: any) => m.op === op).length, op)
  expect(await count('claim')).toBe(0)
  await field.press('Enter')
  await expect(page.locator('.pt-letter')).toContainText('再发一条')
  expect(await count('claim')).toBe(0)
  await shot(page, 'busy-claim')
  await emit(page, { type: 'lease', state: 'idle' })
  await expect.poll(() => count('claim')).toBe(1)
  await expect(page.locator('.thread-main .thread-log .pt-work')).toHaveText('正在恢复对话')
  await expect(page.locator('.thread-main .thread-state')).toHaveCount(1)
  await expect(page.locator('.thread-main .pt-letter')).toHaveCount(0)
  await expect(page.locator('.thread-main .pt-pending')).toContainText('再发一条')
  expect(await count('send')).toBe(0)
  await emit(page, { type: 'acquired' }, { type: 'loaded', capabilities: { files: true } })
  await expect.poll(() => count('send')).toBe(1)
  await emit(page, { type: 'transferred' })
  await expect(field).toBeVisible()
  await expect(page.locator('.thread-question').first()).toHaveText(prior[0].text!)
})

test('a waiting message follows a clean writer exit without claiming or replaying twice', async ({
  page,
}) => {
  const field = await open(page)
  await emit(page, ...prior, { type: 'lease', state: 'busy' })
  await field.fill('等原设备完成')
  await field.press('Enter')
  await expect(page.locator('.pt-letter')).toContainText('等原设备完成')
  const ops = () =>
    page.evaluate(() =>
      (window as any).inputs
        .filter((m: any) => m.op === 'send' || m.op === 'claim')
        .map((m: any) => [m.op, m.text]),
    )
  expect(await ops()).toEqual([])
  await emit(page, { type: 'lease', state: 'closed' })
  await page.evaluate(() => (window as any).exitChat(72))
  await expect.poll(ops).toEqual([['send', '等原设备完成']])
  await expect(page.locator('.pt-letter')).toHaveCount(0)
  await expect(field).toBeVisible()
  expect(await ops()).toEqual([['send', '等原设备完成']])
})
test('chat and transfer operations use one quiet label, no duplicated shell command or spinner', async ({
  page,
}) => {
  await open(page)
  await theme(page)
  const turnId = 'guided'
  const command = (id: string, text: string, status = 'inProgress') => ({
    type: 'item',
    kind: 'commandExecution',
    turnId,
    id,
    text,
    status,
    title: '执行 ' + text,
    action: 'execute',
  })
  const first = 'pt chat 84c1d973-6349-4e5a-9495-6cfafa0a5685'
  const next = first + ' --cursor token'
  const cp = 'pt cp README.md @dev:README.md'
  const timeline = page.locator('.thread-main .thread-log')
  await emit(
    page,
    { type: 'working', turnId },
    { type: 'item', id: 'msg', kind: 'userMessage', turnId, text: '参考之前的对话，把文档发到服务器。' },
    command('1', first),
  )
  await expect(timeline.getByText('正在查阅对话', { exact: true })).toBeVisible()
  await emit(page, command('1', first, 'completed'), command('2', next))
  await expect(timeline.getByText('正在查阅对话 2 次', { exact: true })).toHaveCount(1)
  await emit(page, command('2', next, 'completed'), command('3', cp))
  await expect(timeline.getByText('正在查阅对话 2 次，传输 1 次文件', { exact: true })).toBeVisible()
  await expect(timeline.locator('.pt-work')).toHaveCount(0)
  await expect(timeline).not.toContainText(/pt chat|pt cp|--cursor/)
  await shot(page, 'guided-tools')
  await emit(
    page,
    command('3', cp, 'completed'),
    { type: 'item', id: 'res', kind: 'agentMessage', text: '文档已传输。', turnId },
    { type: 'item', kind: 'turnEnd', turnId, id: 'end', status: 'completed' },
    { type: 'done', turnId, status: 'completed' },
  )
  await expect(timeline.getByText('已查阅对话 2 次，传输 1 次文件', { exact: true })).toBeVisible()
  await expect(timeline).not.toContainText(/pt chat|pt cp|--cursor/)
})

test('scoped conversation activity without a visible shell event', async ({ page }) => {
  await open(page)
  await emit(
    page,
    { type: 'working', turnId: 'read' },
    { type: 'item', kind: 'userMessage', id: 'q', turnId: 'read', text: '查阅这个对话' },
  )
  const send = (state: string) =>
    page.evaluate((state) => {
      const w = window as any
      w.emitPane('panetide-tool', { chatId: w.created.at(-1).id, tool: 'chat', id: 'one', state })
    }, state)
  await send('running')
  await expect(page.getByText('正在查阅对话', { exact: true })).toBeVisible()
  await expect(page.locator('.thread-main .pt-work')).toHaveCount(0)
  await send('finished')
  await expect(page.getByText('已查阅对话', { exact: true })).toBeVisible()
  await page.evaluate(() => {
    const w = window as any
    for (const state of ['running', 'finished'])
      w.emitPane('panetide-tool', {
        chatId: w.created.at(-1).id,
        tool: 'chat_wait',
        id: 'wait',
        state,
        outcome: state === 'finished' ? 'timeout' : undefined,
      })
  })
  await expect(page.getByText('暂未收到回复', { exact: true })).toBeVisible()
  await shot(page, 'wait-timeout')
  await expect(page.locator('.thread-main .thread-log')).not.toContainText('pt chat')
})

test('same message matches, native queue and model reroute preserve chat configuration', async ({
  page,
}) => {
  const field = await open(page)
  await emit(
    page,
    { type: 'loaded', capabilities: { resumeInterrupted: true } },
    { type: 'item', kind: 'userMessage', id: 'three', turnId: 'T', text: '对照工作区与工作区配置' },
    { type: 'item', kind: 'modelRerouted', id: 'model:T', turnId: 'T', text: '备用模型' },
    {
      type: 'item',
      kind: 'turnEnd',
      id: 'end:T',
      turnId: 'T',
      status: 'interrupted',
      durationMs: 11000,
    },
    { type: 'nativeQueue', queue: [{ id: 'q', text: '稍后检查' }] },
  )
  await expect(page.getByText('本轮改用 备用模型')).toBeVisible()
  await expect(page.getByLabel('待发送消息')).toContainText('稍后检查')
  await field.press('Meta+f')
  await page.getByLabel('在对话中查找').fill('工作区')
  await expect(page.locator('.pt-find small')).toHaveText('1 / 2')
  await page.getByLabel('下一个结果').click()
  await expect(page.locator('.pt-find small')).toHaveText('2 / 2')
  await page.getByLabel('关闭查找').click()
  await emit(page, { type: 'nativeQueue', queue: [] })
  await shot(page, 'interrupt')
  await page.locator('.pt-continue').click()
  await expect
    .poll(() => page.evaluate(() => (window as any).inputs.filter((m: any) => m.op === 'continue')))
    .toHaveLength(1)
})

test('worker updates do not mix timelines or reopen a closed panel', async ({ page }) => {
  await open(page)
  const worker = { id: 'helper', name: '检查配置', busy: true, model: 'Claude', effort: 'high' }
  const entry = {
    type: 'item',
    kind: 'agentMessage',
    id: 'child-text',
    turnId: 'sub',
    text: '正在检查配置。',
  }
  await emit(
    page,
    { type: 'summary', name: '检查配置', id: 'helper', status: 'active', entries: [] },
    { type: 'workerItem', worker, entry },
  )
  await expect(page.locator('.thread-companion')).toContainText('正在检查配置。')
  await expect(page.locator('.thread-main')).not.toContainText('正在检查配置。')
  await expect(page.locator('.thread-companion')).toContainText('Claude · high')
  await page.evaluate(() => {
    ;(window as any).onInput = (m: any) => m.op === 'inspect'
  })
  await page.locator('.thread-companion .pt-refresh').first().click()
  const token = await page.evaluate(
    () => (window as any).inputs.find((m: any) => m.op === 'inspect').requestId,
  )
  expect(token).toBeTruthy()
  await page.getByLabel('关闭子代理').click()
  await emit(
    page,
    { type: 'workerPage', id: 'helper', requestId: token, entries: [entry] },
    { type: 'summary', id: 'helper', requestId: token, status: 'idle', name: '过期的结果' },
  )
  await emit(page, {
    type: 'workerItem',
    worker: { ...worker, busy: false },
    entry: { ...entry, text: '已结束。' },
  })
  await expect(page.locator('.thread-companion:visible')).toHaveCount(0)
})

test('only two plain Esc presses in the focused conversation interrupt its active turn', async ({
  page,
}) => {
  const field = await open(page)
  await emit(page, { type: 'working', turnId: 'esc-live' })
  await field.focus()
  await field.press('Escape')
  await expect(page.getByText('再次按 Esc 停止')).toBeVisible()
  await shot(page, 'esc-armed')
  await field.press('Shift+Escape')
  await field.press('Escape')
  await field.press('a')
  const stopped = () => page.evaluate(() => (window as any).inputs.filter((m: any) => m.op === 'stop'))
  expect(await stopped()).toEqual([])
  await field.press('Escape')
  await field.press('Escape')
  await expect.poll(stopped).toEqual([expect.objectContaining({ expectedTurnId: 'esc-live' })])
  await expect(field).toHaveValue('a')
})

test('an edit restores quotes and mentions and blocks a missing document before rollback', async ({
  page,
}) => {
  await page.addInitScript(() => {
    ;(window as any).structuredHistory = 'codex'
  })
  await open(page)
  await page.evaluate(() => {
    ;(window as any).attachmentUnavailable = true
  })
  const entry = {
    ...prior[0],
    text: '> 上一段\n\n参考 @方案',
    quote: '上一段',
    source: 'x',
    refs: [{ kind: 'chat', name: 'chat0', label: '方案', token: '@方案' }],
    editable: true,
  }
  await emit(
    page,
    { type: 'loaded', capabilities: { edit: true, files: true } },
    { ...entry, attachments: [{ key: 'upload:file', name: '清单.txt', type: 'text/plain' }] },
    ...prior.slice(1),
  )
  await page.getByLabel('编辑消息').click()
  const input = page.getByLabel('编辑已发送消息')
  await expect(input).toHaveValue('参考 @方案')
  await expect(page.locator('.pt-revision')).toContainText('上一段')
  await expect(page.locator('.pt-revision')).toContainText('原附件已不可用')
  const send = page.locator('.pt-revision').getByText('发送', { exact: true })
  await input.fill('请看附件')
  await expect(send).toBeDisabled()
  await input.press('Escape')
  await page.evaluate(() => {
    ;(window as any).attachmentUnavailable = false
    ;(window as any).fixtureAttachment = new Uint8Array([65]).buffer
  })
  await page.getByLabel('编辑消息').click()
  await expect(send).toBeDisabled()
  await input.fill('参考')
  await input.fill('参考 @方案')
  await expect(send).toBeDisabled()
  await input.fill('再参考 @方案')
  await expect(send).toBeEnabled()
  await send.click()
  await expect
    .poll(() => page.evaluate(() => (window as any).inputs.find((m: any) => m.op === 'edit')))
    .toMatchObject({
      text: expect.stringContaining('> 上一段\n\n再参考 @方案\n对话 "方案" · pt chat chat0'),
      files: [{ image: false, path: expect.stringContaining('清单.txt') }],
    })
})

test('one net change summary replaces tool totals and disappears when the final patch is empty', async ({
  page,
}) => {
  await open(page)
  const event = (kind: string, id: string, diff: string) => ({
    type: 'item',
    kind,
    id,
    turnId: 'one',
    status: 'completed',
    text: 'app.ts',
    changes: diff ? [{ path: 'app.ts', diff }] : [],
  })
  await emit(
    page,
    prior[0],
    event('fileChange', '1', '@@ -1 +1,2 @@\n-old\n+new\n+second'),
    event('fileChange', '2', '@@ -2 +1,0 @@\n-second'),
    event('turnDiff', 'diff:one', '@@ -1 +1 @@\n-old\n+new'),
    prior[1],
    prior[2],
  )
  const toggle = page.getByRole('button', { name: /已修改 1 个文件/ })
  await expect(toggle).toHaveCount(1)
  await expect(toggle).toContainText('+1−1')
  await expect(page.locator('.pt-changes')).toHaveCount(0)
  await toggle.click()
  await expect(page.locator('.pt-changes pre')).toHaveCount(1)
  await shot(page, 'net-diff')
  await emit(page, event('turnDiff', 'diff:one', ''))
  await expect(toggle).toHaveCount(0)
  await expect(page.locator('.pt-changes')).toHaveCount(0)
})

test('terminal receipt leaves one full width command, including completed replay', async ({ page }) => {
  await open(page)
  const turnId = 'shell'
  const item = {
    type: 'item',
    kind: 'commandExecution',
    id: 'cmd',
    text: 'pt @dev run "df -h /work/private-dir"',
    turnId,
  }
  await emit(
    page,
    { type: 'working', turnId },
    { type: 'item', kind: 'userMessage', id: 'input', turnId, text: '核对磁盘用量' },
    { ...item, status: 'inProgress' },
  )
  await page.evaluate(() => {
    const w = window as any
    const event = {
      chatId: w.created.at(-1).id,
      channel: w.lastChatChannel,
      id: 'job',
      tool: 'terminal_connect',
      device: '测试',
      title: 'df -h /work/private-dir',
      state: 'running',
    }
    w.emitPane('panetide-running', event)
    w.emitPane('panetide-control', event)
  })
  const log = page.locator('.thread-main .thread-log')
  await expect(log.getByText(/^正在运行 /)).toBeVisible()
  await expect(page.locator('.pt-app-card,.tool-activity,.pt-work')).toHaveCount(0)
  await expect(page.locator('button[aria-label^=停止]:visible')).toHaveCount(1)
  await page.evaluate(() => (window as any).emitPane('panetide-ended', { id: 'job', status: 'success' }))
  await emit(
    page,
    { type: 'interaction', id: 'cmd', turnId: 'another', text: 'wrong turn' },
    { type: 'interaction', id: 'cmd', turnId, text: '--filter=' },
    { type: 'interaction', id: 'cmd', turnId, text: 'project-42\n' },
    { ...item, status: 'completed', output: 'Disk C 20 GB\n' + 'path'.repeat(140) },
    { type: 'item', id: 'response', kind: 'agentMessage', text: '检查完毕', turnId },
    { type: 'item', kind: 'turnEnd', turnId, id: 'end', status: 'completed' },
    { type: 'done', turnId, status: 'completed' },
  )
  const button = log.locator('.pt-fold > button')
  await expect(button).toHaveCount(1)
  await button.click()
  await expect(log.locator('.pt-shell pre')).toContainText('Disk C')
  await expect(log.locator('.pt-command')).toContainText('df -h /work/private-dir')
  await expect(log.locator('.pt-command')).toContainText('--filter=project-42')
  await expect(log).not.toContainText('wrong turn')
  for (const width of [1280, 790]) {
    await page.setViewportSize({ width, height: 824 })
    await expect
      .poll(() =>
        log.locator('.pt-shell pre').evaluate((el) => {
          const w = el.closest('.thread-column')!.clientWidth
          return el.scrollWidth > el.clientWidth && el.clientWidth > w - 4
        }),
      )
      .toBe(true)
    const start = await button.evaluate(
      (el) =>
        el.querySelector('svg')!.getBoundingClientRect().left -
        el.closest('.thread-column')!.getBoundingClientRect().left,
    )
    expect(start).toBeLessThan(2)
    expect(start).toBeGreaterThanOrEqual(-1)
    await shot(page, 'full-command-' + width)
  }
})

test('long shell lines expand in place and copy separately from the scrollable output', async ({
  page,
}) => {
  await open(page)
  const command = 'git status -- ' + 'folder/long-path/'.repeat(30) + 'project'
  const output = Array.from({ length: 50 }, (_, i) => 'row ' + i).join('\n')
  await emit(
    page,
    { type: 'working', turnId: 'tool' },
    {
      type: 'item',
      kind: 'commandExecution',
      turnId: 'tool',
      id: 'line',
      text: command,
      status: 'completed',
      output,
    },
  )
  const shell = page.locator('.pt-shell')
  await page.locator('[data-message="line"] > button').click()
  const line = shell.locator('.pt-command div')
  await expect(line).toHaveAttribute('aria-expanded', 'false')
  expect((await line.boundingBox())!.height).toBeLessThanOrEqual(40)
  await line.press('Enter')
  await expect(line).toHaveAttribute('data-expanded', 'true')
  expect((await line.boundingBox())!.height).toBeGreaterThan(50)
  const block = shell.locator('pre')
  expect((await block.boundingBox())!.height).toBeLessThanOrEqual(145)
  await expect
    .poll(() =>
      block.evaluate(
        (el) => el.getBoundingClientRect().bottom - el.firstElementChild!.getBoundingClientRect().bottom,
      ),
    )
    .toBeGreaterThanOrEqual(-1)
  await page.evaluate(() =>
    Object.defineProperty(navigator, 'clipboard', {
      value: {
        writeText(text: string) {
          ;(window as any).copied = text
        },
      },
    }),
  )
  for (const [name, value] of [
    ['复制命令', command],
    ['复制输出', output],
  ]) {
    const copy = shell.getByRole('button', { name, exact: true })
    await copy.hover()
    await expect(copy).toHaveCSS('opacity', '1')
    await copy.click()
    await expect.poll(() => page.evaluate(() => (window as any).copied)).toBe(value)
  }
  await block.evaluate((e) => {
    e.scrollTop = -e.scrollHeight
  })
  await expect.poll(() => block.evaluate((e) => e.style.getPropertyValue('--fade-top'))).toBe('0px')
})

test('long tool output loads on expansion, validates the item, retries and reuses the response', async ({
  page,
}) => {
  await open(page)
  await page.evaluate(() => {
    const w = window as any
    w.onInput = (msg: any, send: any) => {
      if (msg.op !== 'itemOutput') return false
      const result = { type: 'itemOutput', id: msg.itemId, turnId: msg.turnId, requestId: msg.requestId }
      send({ ...result, id: 'wrong', status: 'part', text: 'wrong data' })
      if (!w.count) {
        w.count = 1
        send({ ...result, status: 'failed' })
      } else {
        w.count++
        send({ ...result, status: 'part', text: 'complete part 1' })
        send({ ...result, status: 'part', text: ' and part 2' })
        send({ ...result, status: 'completed' })
      }
      return true
    }
  })
  await emit(page, { type: 'loaded', capabilities: { itemOutput: true } }, ...prior, {
    type: 'item',
    kind: 'commandExecution',
    id: 'huge',
    turnId: 'another',
    text: 'cat output.log',
    output: 'end-only',
    truncated: true,
    expandOutput: true,
    status: 'completed',
    exitCode: 0,
  })
  const row = page.locator('[data-message="huge"] > button').first()
  await expect(row).toBeVisible()
  expect(await page.evaluate(() => (window as any).count)).toBeUndefined()
  await row.click()
  await expect(page.locator('.pt-shell pre')).toContainText('end-only')
  await page.getByRole('button', { name: '重新读取输出' }).click()
  await expect(page.locator('.pt-shell pre')).toContainText('complete part 1 and part 2')
  await expect(page.locator('.pt-shell pre')).not.toContainText('wrong data')
  await row.click()
  await expect(page.locator('.pt-shell pre')).toHaveCount(0)
  await row.click()
  await expect(page.locator('.pt-shell pre')).toContainText('complete part 1 and part 2')
  expect(await page.evaluate(() => (window as any).count)).toBe(2)
  // Hydrating a native item must outlast the open fold and the connection.
  await expect
    .poll(() =>
      page.evaluate(() => {
        const chat = (window as any).created.at(-1).id
        return JSON.parse(sessionStorage.getItem('library:' + chat + ':') || '{}')
          .turns?.flatMap((t: any) => t.items)
          .find((i: any) => i.id === 'huge')?.output
      }),
    )
    .toBe('complete part 1 and part 2')
})
test('the native queue shares one row layout and never converts attachment messages into text', async ({
  page,
}) => {
  await open(page)
  const queue = [
    { id: 'q', text: '第一个', editable: true },
    { id: 'image', text: '[附件]', editable: false },
  ]
  await page.evaluate((initial) => {
    const w = window as any
    let version = 10,
      rejected = false
    w.onInput = (msg: any, send: any) => {
      if (msg.op !== 'queue') return false
      if (!rejected) {
        rejected = true
        send({
          type: 'notice',
          op: 'queue',
          requestId: msg.requestId,
          message: '排队消息已变化，请核对后再试',
        })
        return true
      }
      const index = initial.findIndex((q) => q.id === msg.id)
      if (msg.action === 'update') initial[index].text = msg.text
      if (msg.action === 'delete') initial.splice(index, 1)
      if (msg.action === 'move') initial.splice(msg.to, 0, ...initial.splice(index, 1))
      send({ type: 'nativeQueue', queue: structuredClone(initial), version: ++version, manage: true })
      send({ type: 'queueReceipt', id: msg.id, requestId: msg.requestId })
      return true
    }
  }, queue)
  await emit(page, { type: 'nativeQueue', queue, version: 10, manage: true })
  const rows = page.getByLabel('待发送消息').locator('.pt-letter')
  await expect(rows).toHaveCount(2)
  await expect(rows.last().getByLabel('编辑消息')).toHaveCount(0)
  await rows.first().getByLabel('编辑消息').click()
  const editor = rows.first().locator('textarea')
  const text = '消息'.repeat(23000) + '末行'
  await editor.fill(text)
  await expect(editor).toHaveValue(text)
  await editor.fill('已更改')
  await editor.press('Enter')
  await expect(editor).toHaveValue('已更改')
  const header = page.locator('.pt-queue-head')
  await header.click()
  await expect(rows).toHaveCount(0)
  await header.click()
  await expect(editor).toHaveValue('已更改')
  await editor.press('Enter')
  await expect(rows.first()).toContainText('已更改')
  await rows.first().getByLabel('调整顺序').press('ArrowDown')
  await expect(rows.last()).toContainText('已更改')
  await rows.first().getByLabel('取消排队').click()
  await expect(rows).toHaveCount(1)
  await expect
    .poll(() =>
      page.evaluate(() =>
        (window as any).inputs
          .filter((v: any) => v.op === 'queue')
          .map((v: any) => [v.id, v.action, v.version, v.text || v.to || '']),
      ),
    )
    .toEqual([
      ['q', 'update', 10, '已更改'],
      ['q', 'update', 10, '已更改'],
      ['q', 'move', 11, 1],
      ['image', 'delete', 12, ''],
    ])
  await emit(page, { type: 'nativeQueue', queue: [], version: 14, manage: true })
  await expect(rows).toHaveCount(0)
})
test('live patches replace the preview and compact calls the native operation once without sending text', async ({
  page,
}) => {
  const field = await open(page)
  await emit(page, { type: 'loaded', capabilities: { compact: true } }, ...prior)
  await field.fill('/compact')
  await expect(page.locator('.pt-commands')).toContainText('压缩当前对话')
  await field.press('Enter')
  await expect
    .poll(() =>
      page.evaluate(() => (window as any).inputs.filter((v: any) => v.op === 'compact').length),
    )
    .toBe(1)
  await expect(field).toHaveValue('')
  await expect(page.getByText('正在压缩上下文', { exact: true })).toHaveCount(1)
  await emit(page, { type: 'notice', op: 'compact', message: '暂时无法压缩当前对话' })
  await expect(page.getByText('正在压缩上下文', { exact: true })).toHaveCount(0)
  const update = {
    type: 'patch',
    turnId: 'edit',
    id: 'p',
    status: 'inProgress',
    kind: 'fileChange',
    text: 'some.ts',
  }
  await emit(
    page,
    { type: 'working', turnId: 'edit' },
    { ...update, changes: [{ path: 'some.ts', diff: '+old' }] },
  )
  await page.locator('[data-message="p"] > button').first().click()
  await expect(page.locator('.pt-patch')).toContainText('+old')
  await emit(page, { ...update, changes: [{ path: 'some.ts', diff: '+new' }] })
  await expect(page.locator('.pt-patch')).toContainText('+new')
  await expect(page.locator('.pt-patch')).not.toContainText('+old')
  const huge = '+start\n' + '+测文件差异\n'.repeat(31000) + '+最后一行'
  await emit(page, { ...update, changes: [{ path: 'some.ts', diff: huge }] })
  await expect
    .poll(() => page.locator('.pt-patch').evaluate((node) => node.textContent?.includes('+最后一行')))
    .toBe(true)
  await emit(
    page,
    { ...update, type: 'item', status: 'completed', changes: [{ path: 'some.ts', diff: '+end' }] },
    { ...update, changes: [{ path: 'some.ts', diff: '+late' }] },
  )
  await expect(page.locator('.thread-log')).not.toContainText('+late')
})

test('out-of-order receipts attach to one native command, failures keep their outcome', async ({
  page,
}) => {
  await open(page)
  await emit(
    page,
    { type: 'working', turnId: 'early' },
    { type: 'item', kind: 'userMessage', id: 'input', turnId: 'early', text: '查看目录' },
  )
  const log = page.locator('.thread-main .thread-log')
  const operation = (id: string, tool: string, status?: string) =>
    page.evaluate(
      ({ id, tool, status }) => {
        const w = window as any
        if (status) w.emitPane('panetide-ended', { id, status })
        else
          w.emitPane('panetide-running', {
            chatId: w.created.at(-1).id,
            channel: w.lastChatChannel,
            id,
            tool,
          })
      },
      { id, tool, status },
    )
  await operation('job-early', 'server_ssh')
  await expect(log.getByText('正在运行命令', { exact: true })).toHaveCount(1)
  const item = {
    type: 'item',
    kind: 'commandExecution',
    turnId: 'early',
    id: 'cmd',
    text: 'pt @host pwd',
  }
  await emit(page, { ...item, status: 'inProgress' })
  await operation('job-early', 'server_ssh', 'success')
  await expect(log.getByText(/^正在运行 /)).toHaveCount(1)
  await expect(log.locator('.pt-app-card')).toHaveCount(0)
  await emit(page, { ...item, status: 'completed', output: '/workspace' })
  await expect(log.locator('.pt-fold > button')).toHaveCount(1)
  await log.locator('.pt-fold > button').click()
  await expect(log.locator('pre')).toContainText('/workspace')
  await operation('job-file', 'file_transfer')
  await operation('job-file', 'file_transfer', 'failed')
  await expect(log.locator('.pt-run .pt-shell')).toBeVisible()
  await expect(log.getByText('传输文件未完成', { exact: true })).toBeVisible()
})

test('a split large result does not disconnect the channel or damage the following UTF-8 text', async ({
  page,
}) => {
  await open(page)
  await page.evaluate(() => {
    const w = window as any
    w.emitChat({ type: 'working', turnId: 'split-result' })
    // The input may contain a large structured payload. Only the displayed
    // fields should become part of the text view or of the saved journal.
    w.emitChat({
      type: 'item',
      kind: 'agentMessage',
      turnId: 'split-result',
      id: 'first',
      extra: 'x'.repeat(16 * 1024 * 1024 + 8192),
      text: '第一条好',
    })
    w.emitChat({
      type: 'item',
      kind: 'agentMessage',
      turnId: 'split-result',
      id: 'next',
      text: '下一条完整😀',
    })
  })
  await expect(page.locator('.thread-log')).toContainText('第一条好')
  await expect(page.locator('.thread-log')).toContainText('下一条完整😀')
  await expect(page.locator('.thread-log')).not.toContainText('会话数据异常')
})

test('after completion, related operations have one summary and expand directly to the original tools', async ({
  page,
}) => {
  await open(page)
  const turnId = 'run'
  const rows = ['q1', 'q2'].map((id) => ({
    type: 'item',
    kind: 'commandExecution',
    id,
    turnId,
    text: 'pt chat read ' + id,
    status: 'completed',
    output: 'found ' + id,
    exitCode: 0,
  }))
  await emit(
    page,
    { type: 'working', turnId },
    { type: 'item', id: 'u', turnId, kind: 'userMessage', text: '对照两条对话' },
    ...rows,
    { type: 'item', id: 'a', turnId, kind: 'agentMessage', text: '已核对。' },
    { type: 'item', kind: 'turnEnd', turnId, id: 'end', status: 'completed' },
    { type: 'done', turnId, status: 'completed' },
  )
  const timeline = page.locator('.thread-main .thread-log')
  const summary = timeline.getByText('已查阅对话 2 次', { exact: true })
  await expect(summary).toHaveCount(1)
  await summary.click()
  await expect(timeline.locator('.pt-run > .pt-fold')).toHaveCount(2)
})

test('a manual compaction queues a follow-up until its native turn ends without starting a second turn early', async ({
  page,
}) => {
  const editor = await open(page)
  await emit(page, { type: 'loaded', capabilities: { compact: true, steer: true } }, ...prior)
  const compact = {
    type: 'item',
    kind: 'contextCompaction',
    turnId: 'manual',
    text: '压缩上下文',
    id: 'compact-item',
  }
  const sends = () =>
    page.evaluate(() =>
      (window as any).inputs
        .filter((v: any) => v.op === 'send' && v.text === '继续之前的工作')
        .map((v: any) => v.expectedTurnId || 'fresh'),
    )
  await editor.fill('/compact')
  await editor.press('Enter')
  const state = page.getByText('正在压缩上下文', { exact: true })
  await expect(state).toHaveCount(1)
  await emit(page, { type: 'working', turnId: 'manual' }, { ...compact, status: 'inProgress' })
  await expect(state).toHaveCount(1)
  await editor.fill('继续之前的工作')
  await editor.press('Enter')
  await expect(page.locator('.pt-letter-snapshot')).toContainText('继续之前的工作')
  expect(await sends()).toEqual([])
  await emit(
    page,
    { ...compact, status: 'completed' },
    { type: 'item', id: 'end:manual', turnId: 'manual', kind: 'turnEnd', text: '', status: 'completed' },
    { type: 'done', turnId: 'manual', status: 'completed' },
  )
  await expect.poll(sends).toEqual(['fresh'])
  await expect(state).toHaveCount(0)
})
