import { dockRight } from './dockRight'
import { test, expect, type Page } from '@playwright/test'
import { leaveSettings, mockIpc, startChat } from './ipc'

async function connect(page: Page) {
  await mockIpc(page)
  await page.addInitScript(() => {
    const w = window as any
    w.quotaData = {
      email: 'alex@example.com',
      plan: 'plus',
      remaining: 43,
      meters: [
        { period: '5h', remaining: 76, resetsAt: Math.floor(Date.now() / 1000) + 4800 },
        { period: 'week', remaining: 43, resetsAt: Math.floor(Date.now() / 1000) + 280000 },
      ],
    }
  })
  await page.goto('/')
  await page.locator('.welcome-add').click()
  await page.locator('.quick-host:enabled').first().click()
  await leaveSettings(page)
}
async function shot(
  page: Page,
  name: string,
  clip?: { x: number; y: number; width: number; height: number },
) {
  if (process.env.PT_REVIEW && test.info().project.name === 'mac-webkit') {
    await page.waitForTimeout(195)
    await page.screenshot({ path: process.env.PT_REVIEW + '/' + name + '.png', clip })
  }
}
test('server snapshot paints before a slow provider refresh, without saving meters locally', async ({
  page,
}) => {
  await connect(page)
  const row = page.locator('.quota-strip')
  await expect(row).toHaveCount(1)
  await page.evaluate(() => {
    const c = JSON.parse(sessionStorage.mockConnection)
    const now = Math.floor(Date.now() / 1000)
    c.quotaSnapshot = {
      [c.instance]: {
        email: 'alex@example.com',
        ageMs: 35 * 60000,
        meters: [
          { period: 'week', remaining: 73, resetsAt: now + 290000 },
          { period: '5h', remaining: 18, resetsAt: now - 10 },
        ],
      },
      removed: { meters: [{ period: 'month', remaining: 97 }] },
    }
    sessionStorage.mockConnection = JSON.stringify(c)
  })
  await page.addInitScript(() => {
    const w = window as any
    w.quotaBarrier = new Promise<void>((resolve) => {
      w.continueQuota = resolve
    })
  })
  await page.reload()
  await expect(row).toHaveCount(1)
  await expect(row).toHaveAccessibleName(/每周额度剩余 73%/)
  await expect(row.locator('.quota-track')).toHaveCount(1)
  await row.hover()
  await expect(page.locator('.quota-detail')).toContainText('35 分钟前更新')
  await shot(page, 'quota-login', { x: 0, y: 380, width: 300, height: 444 })
  expect(await page.evaluate(() => (window as any).quotaLookups)).toBe(1)
  expect(
    await page.evaluate(() => Object.entries(localStorage).find(([k]) => k.endsWith('.servers'))?.[1]),
  ).not.toMatch(/quotaSnapshot|remaining|resetsAt/)
  await page.evaluate(() => (window as any).continueQuota())
  await expect(row).toHaveAccessibleName(/每周额度剩余 43%/)
  await expect(row.locator('.quota-track')).toHaveCount(2)
  await expect(page.locator('.quota-detail')).toContainText('76%')
})

test('one row per allowance, period order, anchored detail and no repeated request', async ({
  page,
}) => {
  await connect(page)
  const row = page.locator('.quota-strip').first()
  await expect
    .poll(() =>
      page.evaluate(() => {
        const stored = Object.entries(localStorage).find(([k]) => k.endsWith('.servers'))
        const summary = JSON.parse(stored?.[1] || '[]').find((s: any) => s.details?.agents?.length)
        return summary?.details?.agents[0]
      }),
    )
    .toMatchObject({ accountLabel: 'alex@example.com' })
  expect(
    await page.evaluate(() => Object.entries(localStorage).find(([k]) => k.endsWith('.servers'))?.[1]),
  ).not.toContain('remaining')
  await expect(row).toBeVisible()
  await expect(row.locator('.quota-track')).toHaveCount(2)
  await expect(row.locator('.quota-track').first()).toHaveAttribute('data-period', 'week')
  await row.hover()
  await expect(page.locator('.quota-detail')).toContainText('alex@example.com')
  await shot(page, 'quota', { x: 0, y: 390, width: 595, height: 434 })
  expect(await page.evaluate(() => (window as any).quotaLookups)).toBe(1)
  await page.keyboard.press('Escape')
  await expect(page.locator('.quota-detail')).toHaveCount(0)
})
test('one stable introduction while moving across adjacent rows', async ({ page }) => {
  await connect(page)
  const buttons = page.locator('.nav-line.chat .nav-name')
  await buttons.nth(0).hover()
  const dialog = page.locator('.rail-peek')
  await expect(dialog).toBeVisible()
  const prior = await dialog.elementHandle()
  await buttons.nth(1).hover()
  await expect(dialog.locator('strong')).toHaveText(
    await buttons.nth(1).locator('span').first().innerText(),
  )
  expect(await prior?.evaluate((n) => n.isConnected)).toBe(true)
  await shot(page, 'intro', { x: 0, y: 0, width: 660, height: 640 })
  await buttons.nth(1).click()
  await expect(dialog).toHaveCount(0)
})

test('five visual themes, light default, compact allowance and sidebar matching sign-in', async ({
  page,
}) => {
  await connect(page)
  await expect(page.locator('html')).toHaveAttribute('data-theme', 'gpt-light')
  await page.getByRole('button', { name: '外观设置' }).click()
  const buttons = page.locator('.themes button')
  await expect(page.locator('.settings-title .back')).toHaveCount(0)
  await buttons.nth(4).hover()
  await expect(page.locator('.theme-preview')).toHaveAttribute('data-sample', 'ocean')
  await expect(page.locator('html')).toHaveAttribute('data-theme', 'gpt-light')
  await expect(buttons).toHaveText(['浅色', '深色', '晨雾', '星云', '潮汐'])
  for (const [i, value] of ['gpt-light', 'gpt-dark', 'dawn', 'nebula', 'ocean'].entries()) {
    await buttons.nth(i).click()
    await page.mouse.move(20, 85)
    await expect(page.locator('html')).toHaveAttribute('data-theme', value)
    await shot(page, 'look-' + value)
    await page.locator('.quota-strip').first().hover()
    await expect(page.locator('.quota-detail')).toBeVisible()
    const rail = await page.locator('.rail').boundingBox(),
      detail = await page.locator('.quota-detail').boundingBox(),
      strip = await page.locator('.quota-rail').boundingBox()
    expect(detail!.x).toBeGreaterThan(rail!.x + 8)
    expect(detail!.x + detail!.width).toBeLessThan(rail!.x + rail!.width - 8)
    expect(Math.abs(strip!.y - detail!.y - detail!.height - 8)).toBeLessThan(2)
    await expect(page.locator('.quota-detail > div').first()).toContainText('devbox')
    await shot(page, 'rail-' + value, { x: 0, y: 330, width: 255, height: 494 })
  }
  await page.addInitScript(() => {
    ;(window as any).locked = true
  })
  await page.reload()
  await expect(page.locator('.account-gate')).toBeVisible()
  await expect(page.locator('html')).toHaveAttribute('data-theme', 'ocean')
  await shot(page, 'account-ocean', { x: 305, y: 120, width: 670, height: 590 })
})
test('server details retain the disabled program and environment after disconnect', async ({ page }) => {
  await connect(page)
  await page.getByText('设备管理', { exact: true }).click()
  await page.locator('.server-name').first().click()
  await expect(page.locator('.agent-line').first()).toContainText('Codex')
  await expect(page.locator('.env-setup')).toContainText('已就绪')
  await expect(page.getByRole('switch', { name: '允许个人设备复用此连接' })).toHaveCount(0)
  await expect(page.locator('.agent-line').first().locator('.agent-account')).toHaveText(
    'alex@example.com',
  )
  await expect(page.locator('.agent-line').first().locator('.agent-allowance')).toHaveText(
    '本周剩余 43%',
  )
  await shot(page, 'server-ready')
  await page.getByRole('button', { name: '断开连接', exact: true }).click()
  await page.locator('.server-row').first().click()
  await expect(page.locator('.dormant .agent-line').first()).toBeDisabled()
  await expect(page.locator('.dormant .agent-line').first()).toContainText('v0.180.0')
  await expect(page.locator('.dormant .agent-line').first()).toContainText('alex@example.com')
  await expect(page.locator('.dormant .agent-line').first()).not.toContainText('43%')
  await expect(page.locator('.dormant')).not.toContainText('上次连接')
  await expect(page.getByRole('switch', { name: '允许个人设备复用此连接' })).toHaveCount(0)
  await expect(page.getByRole('switch', { name: '自动连接', exact: true })).toBeEnabled()
  await shot(page, 'server-offline')
})
test('close during download, then authorize without installing twice', async ({ page }) => {
  await mockIpc(page)
  await page.goto('/')
  await page.locator('.welcome-local').click()
  await page.getByRole('button', { name: '添加 Agent' }).click()
  const button = (name: string) => page.getByRole('button', { name, exact: true })
  await button('添加 Codex').click()
  await button('Codex 关联已有应用说明').hover()
  await expect(page.getByRole('tooltip')).toContainText('使用已安装的应用')
  await shot(page, 'catalog-help')
  await button('下载并授权 Codex').click()
  await page.evaluate(() => {
    ;(window as any).holdInstall = true
  })
  await button('下载并授权').click()
  await expect(page.locator('progress')).toHaveAttribute('value', '61')
  await shot(page, 'download')
  await page.locator('.catalog-header').getByText('关闭').click()
  await expect(page.locator('.catalog-row').first()).toContainText('下载中 61%')
  await page.evaluate(() => {
    ;(window as any).finishDownload()
  })
  await button('添加 Codex').click()
  await button('授权 Codex').click()
  await expect(page.getByLabel('Codex 设备授权')).toContainText('TEST-1234')
  expect(
    await page.evaluate(
      () => (window as any).setupCalls.filter((x: any) => x.action === 'install').length,
    ),
  ).toBe(1)
})
test('Markdown tasks, streaming jump and pointer affordance', async ({ page }) => {
  await connect(page)
  await page.locator('.nav-actions button').first().click()
  await startChat(page)
  await page.evaluate(() => {
    const w = window as any
    w.emitChat({ type: 'item', id: 'u', kind: 'userMessage', turnId: 'one', text: '临时测试' })
    w.emitChat({
      type: 'item',
      id: 'a',
      kind: 'agentMessage',
      turnId: 'one',
      text:
        '## 七、建议实际开发顺序\n\n### 第一阶段 · 技术验证\n\n- [ ] 验证只读模式\n- [x] 验证多个工作区同时运行\n- [ ] 验证图片预览\n\n- [pt 命令行](src-tauri/src/panetide_cli.py)\n- [工作区路由](src-tauri/src/bridge/workspace.rs)\n\n| 功能 | SSH | 当前 pt |\n|---|---|---|\n| 执行单条命令 | ✅ | ✅ |\n| 标准输入 | ✅ | ✅ |\n\n' +
        '其他内容\n\n'.repeat(45),
    })
    w.emitChat({ type: 'working', turnId: 'one' })
  })
  await expect(page.locator('.task-list-item input')).toHaveCount(3)
  await page.locator('.thread-main .thread-log').evaluate((el) => (el.scrollTop = 0))
  const jump = page.getByLabel('回到最新消息')
  await expect(jump.locator('.pt-latest-dots')).toBeVisible()
  const reading = await page.locator('.thread-main .thread-log').boundingBox()
  const button = await jump.boundingBox()
  expect(Math.abs(reading!.y + reading!.height - button!.y - button!.height - 9)).toBeLessThan(2)
  await expect(jump.locator('svg')).toBeHidden()
  await shot(page, 'tasks')
  await jump.hover()
  await expect(jump.locator('svg')).toBeVisible()
  await expect(jump.locator('.pt-latest-dots')).toBeHidden()
  await shot(page, 'tasks-hover', { x: button!.x - 104, y: button!.y - 33, width: 242, height: 115 })
  await jump.click()
  await expect(jump).toHaveCount(0)
})
test('links use language glyphs and show only applicable remote operations', async ({ page }) => {
  await connect(page)
  await page.locator('.nav-actions button').first().click()
  await startChat(page)
  await page.evaluate(() =>
    (window as any).emitChat({
      type: 'item',
      id: 'a',
      kind: 'agentMessage',
      turnId: 'd',
      text: '相关实现\n\n- [pt 命令行](src-tauri/src/panetide_cli.py:42:3)\n- [工作区路由](src-tauri/src/bridge/workspace.rs)\n- [终端通信](src-tauri/src/endpoint.rs)',
    }),
  )
  const link = page.locator('.pt-path').first()
  await link.hover()
  await expect(page.locator('.pt-file-hint')).toContainText('devbox')
  await expect(page.locator('.pt-file-hint')).toContainText('py:42:3')
  await page.waitForTimeout(400)
  await shot(page, 'links', { x: 245, y: 10, width: 760, height: 415 })
  await link.click({ button: 'right' })
  await expect(page.getByRole('menuitem', { name: '下载到本机…' })).toBeVisible()
  await expect(page.getByRole('menuitem', { name: '在 Finder 中显示' })).toHaveCount(0)
  expect(await page.evaluate(() => (window as any).documentCalls || [])).toHaveLength(0)
  await shot(page, 'file-remote', { x: 245, y: 10, width: 760, height: 430 })
  await page.getByRole('menuitem', { name: '快速查看' }).click()
  await expect(page.locator('.document-preview pre')).toHaveText('preview-only')
})
test('local file menu keeps file location through editor selection', async ({ page }) => {
  await mockIpc(page)
  await page.addInitScript(() => {
    ;(window as any).localPrograms = [
      {
        kind: 'codex',
        key: 'desktop',
        path: '/Applications/Codex.app',
        name: 'Codex',
        version: '0.18',
        problem: '',
      },
    ]
  })
  await page.goto('/')
  await page.locator('.welcome-add').click()
  await page.locator('.quick-host:enabled').first().click()
  await leaveSettings(page)
  await page.locator('.choose-agent').click()
  await page.locator('.agent-options [role=group] [role=menuitem]').last().click()
  await page.getByLabel('选择对话 Agent').click()
  await page.getByRole('group', { name: '本机' }).getByRole('menuitem').click()
  await startChat(page)
  await page.evaluate(() =>
    (window as any).emitChat({
      type: 'item',
      id: 'a',
      kind: 'agentMessage',
      turnId: 'd',
      text: '相关实现\n\n- [pt 命令行](src/panetide_cli.py#L12C3)\n- [工作区路由](src/workspace.rs)',
    }),
  )
  const link = page.locator('.pt-path').first()
  await link.click({ button: 'right' })
  await expect(page.getByRole('menuitem', { name: '复制文件内容' })).toBeVisible()
  await page.getByRole('menuitem', { name: '打开方式' }).hover()
  await expect(page.getByRole('menuitem', { name: 'VS Code', exact: true })).toBeVisible()
  await shot(page, 'file-local', { x: 245, y: 10, width: 820, height: 470 })
  await page.getByRole('menuitem', { name: 'VS Code', exact: true }).click()
  await expect
    .poll(() => page.evaluate(() => (window as any).documentCalls?.[0]))
    .toMatchObject({
      action: 'editor',
      path: 'src/panetide_cli.py',
      editor: 'VS Code',
      line: 12,
      column: 3,
    })
})
test('manual discovery reuses one catalog within one add page', async ({ page }) => {
  await mockIpc(page)
  await page.goto('/')
  await page.locator('.welcome-local').click()
  await page.getByRole('button', { name: '添加 Agent' }).click()
  const search = async (label: string) => {
    const button = (name: string) => page.getByRole('button', { name, exact: true })
    await button('添加 ' + label).click()
    await button('关联已有应用 ' + label).click()
    await button('自动查找 ' + label).click()
    await expect(page.locator('.bundle-choice')).toHaveCount(1)
    await expect(page.locator('.bundle-choice')).toContainText(
      '/usr/bin/' + (label === 'Qoder CN' ? 'qoderclicn' : label.toLowerCase()),
    )
    await page.keyboard.press('Escape')
    await page.keyboard.press('Escape')
    await expect(page.locator('.folder-picker')).toHaveCount(0)
  }
  await search('Codex')
  await search('Qoder CN')
  expect(
    await page.evaluate(() => (window as any).programRequests.filter((r: any) => r.request.find).length),
  ).toBe(1)
})

test('legacy file transfer events do not open a second approval', async ({ page }) => {
  await connect(page)
  await page.evaluate(() => {
    const w = window as any
    w.emitPane('panetide-approval', {
      id: 't1',
      target: '设计工作站',
      expires: Date.now() + 75000,
      call: {
        tool: 'terminal_connect',
        chatId: 'chat0',
        args: { mode: 'exec', command: 'python3 -I -c "verified fixture" write …' },
      },
      transfer: { write: true, path: '~/Documents/评审资料', recursive: true, basename: '方案与图纸' },
    })
  })
  await expect(page.locator('.approval,.tool-activity')).toHaveCount(0)
})

test('conversation dividers stay local and draggable alongside a second pane', async ({ page }) => {
  await page.setViewportSize({ width: 1840, height: 790 })
  await connect(page)
  await page.locator('.nav-actions button').first().click()
  await startChat(page)
  await page.getByLabel('对话面板', { exact: true }).click()
  await page.getByRole('button', { name: '新建侧边聊天' }).click()
  const handle = page.locator('.pt-divider').first()
  await expect(handle).toBeVisible()
  const box = await handle.boundingBox()
  expect(box!.width).toBeGreaterThanOrEqual(8)
  await page.mouse.move(box!.x + 3, box!.y + 108)
  await page.mouse.down()
  await page.mouse.move(box!.x - 49, box!.y + 108, { steps: 5 })
  await page.mouse.up()
  await expect.poll(async () => (await handle.boundingBox())!.x).toBeLessThan(box!.x - 30)
  await page.mouse.move(30, 87)
  expect(await page.evaluate(() => window.getSelection()?.toString())).toBe('')
  await dockRight(page, page.locator('.chat [data-chat=chat1]').first())
  await expect(page.locator('.sash').first()).toBeVisible()
  await expect(handle).toBeVisible()
  await shot(page, 'side-review')
})

test('offline draft remains centered, reconnectable, and preserves text', async ({ page }) => {
  await connect(page)
  await page.locator('.nav-actions button').first().click()
  const text = page.locator('.new-chat textarea')
  await text.fill('保留这条还没有发出的说明')
  const bar = page.locator('.new-chat .pt-toolbar')
  const permission = bar.locator('.permission-button')
  await expect(permission).toBeVisible()
  const label = await permission.textContent()
  const model = bar.locator('.model-trigger')
  await expect(model).toBeVisible()
  const modelLabel = await model.textContent()
  await page.getByRole('button', { name: '设备管理', exact: true }).click()
  await page.locator('.server-name').first().click()
  await page.getByRole('button', { name: '断开连接', exact: true }).click()
  await expect(page.locator('.server-row').first()).toContainText('未连接')
  await leaveSettings(page)
  const content = page.locator('.new-chat .pt-reading')
  const message = content.locator('.draft-greeting h2')
  await expect(message).toContainText('未连接')
  const [a, b] = await Promise.all([content.boundingBox(), message.boundingBox()])
  expect(Math.abs(a!.x + a!.width / 2 - b!.x - b!.width / 2)).toBeLessThan(2)
  expect(Math.abs(a!.y + a!.height / 2 - b!.y - b!.height / 2)).toBeLessThan(36)
  await expect(text).toHaveValue('保留这条还没有发出的说明')
  await expect(permission).toHaveText(label!)
  await expect(permission).toBeDisabled()
  await expect(model).toHaveText(modelLabel!)
  await expect(model).toBeDisabled()
  await expect(text).toBeEditable()
  await expect(page.locator('.new-chat .thread-send')).toBeDisabled()
  await shot(page, 'offline-draft')
  await content.getByRole('button', { name: /重新连接|连接服务器/ }).click()
  await expect(message).toContainText('构建')
  await expect(permission).toBeEnabled()
  await expect(text).toHaveValue('保留这条还没有发出的说明')
  expect(await page.evaluate(() => (window as any).stats.attach)).toBe(0)
})
test('command summary only counts actions and preserves individual failures', async ({ page }) => {
  await connect(page)
  await page.locator('.nav-actions button').first().click()
  await startChat(page)
  await page.evaluate(() => {
    const w = window as any
    for (const key of ['a', 'b']) {
      w.emitChat({ type: 'item', id: key + 'q', kind: 'userMessage', turnId: key, text: '列出设备' })
      for (const i of [0, 1])
        w.emitChat({
          type: 'item',
          turnId: key,
          id: key + i,
          kind: 'commandExecution',
          text: 'ls -la',
          cwd: i && key === 'b' ? '/other' : '/tmp',
          status: i ? 'completed' : 'failed',
          exitCode: i ? 0 : 1,
        })
      w.emitChat({ type: 'item', id: key + 'r', kind: 'agentMessage', turnId: key, text: '完成' })
      w.emitChat({
        type: 'item',
        id: key + 'e',
        kind: 'turnEnd',
        turnId: key,
        status: 'completed',
        text: '',
      })
    }
  })
  const summaries = page.getByRole('button', { name: '已运行 2 条命令', exact: true })
  await expect(summaries).toHaveCount(2)
  await expect(page.getByText(/重试后成功|有操作未成功/)).toHaveCount(0)
  await summaries.last().click()
  await page.getByText('命令执行失败（ls -la）', { exact: true }).click()
  await expect(page.locator('.pt-shell footer')).toContainText('退出码 1')
  await shot(page, 'command-summary')
})

test('shared software hides provider-only actions while the host authorization stays personal', async ({
  page,
}) => {
  await connect(page)
  await expect(page.locator('.quota-strip')).toHaveCount(1)
  await page.evaluate(() => {
    const c = JSON.parse(sessionStorage.getItem('mockConnection')!)
    c.publicAgents = [
      { kind: 'codex', path: c.target.codex, environment: 'Docker', managed: true },
      { kind: 'qoder', path: '/opt/shared/qoder', environment: '宿主机', managed: false },
    ]
    c.profile.instances = { 'Qoder:/opt/shared/qoder': 'test-qoder' }
    sessionStorage.setItem('mockConnection', JSON.stringify(c))
  })
  await page.addInitScript(() => {
    const w = window as any
    w.outKeys = ['test-qoder']
    w.agents = [
      { kind: 'codex', name: 'Codex', version: '0.180.0', path: '/usr/bin/codex', problem: '' },
      {
        kind: 'qoder',
        name: 'Qoder CN',
        version: '1.2.7',
        path: '/opt/shared/qoder',
        problem: '',
        signedOut: true,
      },
    ]
  })
  await page.reload()
  await page.getByText('设备管理', { exact: true }).click()
  await page.locator('.server-name').first().click()
  const rows = page.locator('.agent-entry')
  await expect(rows).toHaveCount(2)
  await rows.first().locator('.agent-line').click()
  await expect(rows.first()).not.toContainText(/公共|Docker|命令行程序/)
  await expect(rows.first().getByRole('button', { name: '移除', exact: true })).toBeVisible()
  await expect(page.getByRole('button', { name: /检查更新|退出账号/ })).toHaveCount(0)
  await rows.nth(1).locator('.agent-line').click()
  await expect(rows.nth(1).getByRole('button', { name: '登录账号', exact: true })).toBeVisible()
  await shot(page, 'provider-login')
  await expect(rows.first().getByRole('button', { name: '移除', exact: true })).not.toBeVisible()
  await rows.first().locator('.agent-line').click()
  await rows.first().getByRole('button', { name: '移除', exact: true }).click()
  await expect(rows.first().getByRole('button', { name: '确认移除' })).toBeVisible()
  await rows.first().getByRole('button', { name: '取消', exact: true }).click()
  await rows.nth(1).locator('.agent-line').click()
  await rows.nth(1).getByRole('button', { name: '登录账号' }).click()
  await expect(rows.nth(1).locator('.xterm')).toBeVisible()
  expect(await page.evaluate(() => (window as any).lastAuth)).toEqual({ registered: 'test-qoder' })
  await rows.nth(1).getByRole('button', { name: '取消登录' }).click()
  expect(await page.evaluate(() => (window as any).accountActions.map((a: any) => a.key))).toEqual([
    'test-qoder',
  ])
})

test('relayed SSH connection shares a confirmed allowance and exposes only timed periods', async ({
  page,
}) => {
  await connect(page)
  await expect(page.locator('.quota-strip')).toHaveCount(1)
  await page.evaluate(() => {
    const c = JSON.parse(sessionStorage.getItem('mockConnection')!)
    c.viaDevice = 'trusted'
    c.profile.instances = { 'Codex:/opt/codex': 'test-codex' }
    sessionStorage.setItem('mockConnection', JSON.stringify(c))
  })
  await page.addInitScript(() => {
    const w = window as any
    w.quotaData = {
      poolId: 'same-account',
      email: 'test@example.org',
      meters: [
        { period: '5h', remaining: 12 },
        { period: 'balance', remaining: 200 },
        { period: 'week', remaining: 0 },
        { period: 'month', remaining: 86 },
      ],
    }
  })
  await page.reload()
  await expect(page.locator('.quota-strip')).toHaveCount(1)
  await expect(page.locator('.quota-strip .quota-track')).toHaveCount(3)
  expect(
    await page
      .locator('.quota-strip .quota-track')
      .evaluateAll((els) => els.map((e) => e.getAttribute('data-period'))),
  ).toEqual(['month', 'week', '5h'])
  await page.locator('.quota-strip').hover()
  await expect(page.locator('.quota-detail')).toContainText('test@example.org')
  await expect(page.locator('.quota-detail .quota-limit')).toHaveCount(3)
  await expect(page.locator('.quota-detail .quota-devices div')).toHaveCount(1)
  await shot(page, 'relayed-allowance', { x: 0, y: 385, width: 565, height: 430 })
})

test('a remote picture uses one binary action, observes cancellation and offers a download for oversized images', async ({
  page,
}) => {
  await connect(page)
  await page.locator('.nav-actions button').first().click()
  await startChat(page)
  await page.evaluate(() => {
    const w = window as any
    w.pendingPreview = true
    w.emitChat({
      type: 'item',
      id: 'a',
      kind: 'agentMessage',
      turnId: 'files',
      text: '[图像](docs/fig.png)',
    })
  })
  const link = page.locator('.pt-path').first()
  await link.click()
  await page.locator('.file-cancel').click()
  await expect(page.getByRole('dialog')).toHaveCount(0)
  const cancelled = await page.evaluate(() => {
    const w = window as any
    w.pendingPreview = false
    return w.documentCalls[0].transfer === w.lastCancel
  })
  expect(cancelled).toBe(true)
  await link.click()
  await expect(page.getByRole('dialog').locator('img')).toBeVisible()
  await page.getByRole('button', { name: '关闭预览' }).click()
  await page.evaluate(() => {
    ;(window as any).oversized = true
  })
  await link.click()
  await expect(page.locator('.document-preview')).toContainText('40.0 MB')
  await expect(page.getByRole('button', { name: '下载到本机' })).toBeVisible()
  expect(await page.evaluate(() => (window as any).documentCalls.map((x: any) => x.action))).toEqual([
    'image',
    'image',
    'image',
  ])
})

test('command rule reveals its full prefix separately and keeps the original decision index', async ({
  page,
}) => {
  await connect(page)
  await page.locator('.nav-actions button').first().click()
  await startChat(page)
  const prefix = 'pt cp "@电脑:项目资料/文档 校验/新建记录/Demo 01.md" ./received.txt'
  await page.evaluate((prefix) => {
    const w = window as any
    w.emitChat({
      type: 'approval',
      id: 'rule-test',
      title: '执行命令',
      reason: '从个人设备复制文件到项目。',
      text: prefix,
      cwd: '~/projects/workspace',
      choices: [
        { label: '允许一次', allow: true, index: 0, primary: true },
        { label: '始终允许…', allow: true, index: 1, prefix },
        { label: '拒绝并停止', allow: false, index: 2 },
      ],
    })
  }, prefix)
  const row = page.locator('.thread-approval').filter({ hasText: '终端' })
  await expect(row.locator('.pt-decisions button')).toHaveCount(3)
  await expect(row.locator('.pt-decisions')).not.toContainText('received.txt')
  const options = row.getByRole('button', { name: '更多审批选项' })
  await options.click()
  const button = page.getByRole('menuitem', { name: '始终允许…', exact: true })
  await button.click()
  await expect(row.locator('pre')).toHaveText(prefix)
  await expect(row.getByRole('button', { name: '确认始终允许' })).toBeVisible()
  await shot(page, 'approval-scope')
  await row.getByRole('button', { name: '返回', exact: true }).click()
  await expect(row.getByRole('button', { name: '允许一次', exact: true })).toBeVisible()
  await shot(page, 'approval-standard')
  await options.click()
  await button.click()
  await row.getByRole('button', { name: '确认始终允许' }).click()
  await expect(row).toHaveCount(0)
})

test('private, relayed and remote allowances keep registration order across disconnect or removal', async ({
  page,
}) => {
  await mockIpc(page)
  await page.addInitScript(() => {
    const w = window as any
    const device = (key: string, name: string, kind = 'codex') => ({
      key,
      name,
      kind,
      path: key.startsWith('ssh:') ? '' : '/tmp/' + key,
      problem: '',
      version: '',
    })
    w.localPrograms = [device('one', 'Codex'), device('two', 'Antigravity', 'antigravity')]
    const shared = device('ssh:published', 'Codex · devbox')
    w.stations = [
      {
        id: 'peer',
        personal: true,
        name: 'Mac mini',
        online: true,
        platform: 'macos',
        cpu: 'aarch64',
        agents: [shared, device('three', 'Codex')],
        capabilities: [],
      },
      {
        id: 'other',
        personal: true,
        name: 'Office',
        online: true,
        platform: 'macos',
        cpu: 'aarch64',
        agents: [shared, device('four', 'Codex')],
        capabilities: [],
      },
    ]
    w.deviceMeters = {
      one: {
        email: 'one@example.org',
        meters: [
          { period: '5h', remaining: 23 },
          { period: 'week', remaining: 54 },
        ],
      },
      two: {
        email: 'two@example.org',
        meters: [
          { period: '5h', remaining: 75, group: 'Pro' },
          { period: 'week', remaining: 55, group: 'Pro' },
          { period: 'month', remaining: 60, group: 'Flash' },
        ],
      },
      'ssh:published': { email: 'shared@example.org', meters: [{ period: 'week', remaining: 35 }] },
      three: { email: 'three@example.org', meters: [{ period: 'week', remaining: 62 }] },
      four: { email: 'four@example.org', meters: [{ period: 'week', remaining: 75 }] },
    }
  })
  await page.goto('/')
  const strips = page.locator('.quota-rail .quota-strip')
  await expect(strips).toHaveCount(4)
  await page.setViewportSize({ width: 1280, height: 1100 })
  await expect(strips).toHaveCount(5)
  await page.setViewportSize({ width: 1280, height: 824 })
  await expect(strips).toHaveCount(4)
  await expect(strips.last()).toHaveAttribute('aria-label', /one@example/)
  await expect(strips.nth(2).locator('.quota-track')).toHaveCount(2)
  await strips.nth(1).hover()
  await expect(page.locator('.quota-detail .quota-devices')).toContainText('devbox')
  await shot(page, 'allowances', { x: 0, y: 300, width: 549, height: 514 })
  await page.keyboard.press('Escape')
  await page.getByRole('button', { name: '更多额度' }).click()
  await expect(page.locator('.quota-more-menu .quota-strip')).toHaveAttribute(
    'aria-label',
    /four@example/,
  )
  await page.keyboard.press('Escape')
  await page.evaluate(() => {
    const w = window as any
    w.stations[0].online = false
    w.emitPane('station-change', {})
  })
  await expect(page.locator('.quota-more')).toHaveCount(1)
  await expect(strips).toHaveCount(4)
  await expect(strips.nth(1)).toHaveAttribute('aria-label', /shared@example/)
  await expect(strips.first().locator('.quota-track').first()).not.toHaveCSS('filter', /grayscale/)
  await strips.first().hover()
  await expect(page.locator('.quota-detail footer')).toContainText(/刚刚更新|前更新/)
  await page.keyboard.press('Escape')
  await page.evaluate(() => {
    const w = window as any
    w.stations[0].online = true
    w.localPrograms = w.localPrograms.slice(1)
    w.emitPane('station-change', {})
  })
  await expect(strips.last()).toHaveAttribute('aria-label', /two@example/)
  await expect(strips.first()).toHaveAttribute('aria-label', /four@example/)
  expect(
    await page.evaluate(
      () => (window as any).quotaDevices.filter(([, k]: string[]) => k === 'ssh:published').length,
    ),
  ).toBe(2)
})

test('runtime detail groups checks, shared install directory and workspace without extra inspections', async ({
  page,
}) => {
  await mockIpc(page)
  await page.addInitScript(() => {
    const w = window as any
    w.runtimeComponents = [
      { name: 'Python', version: '3.12.6', source: '现有环境', path: '/usr/bin/python3' },
      { name: 'Node.js', version: '24.24.0', source: 'PaneTide', path: '~/.panetide/toolchain/node' },
    ]
    w.localPrograms = [
      {
        key: 'local',
        path: '/Applications/Codex.app/Contents/Resources/codex',
        name: 'Codex',
        version: '0.180.0',
        kind: 'codex',
        problem: '',
      },
    ]
    w.diagnosis = { codex: true, login: true, directory: true, sandbox: 'ok', executor: true }
  })
  await page.goto('/')
  await page.locator('.welcome-local').click()
  const detail = page.locator('.machine-detail')
  await expect(detail.locator('.remote-group h3')).toContainText(['设备信息', 'Agent 列表', '运行环境'])
  await expect(detail.getByRole('button', { name: '选择运行环境安装位置' })).toContainText(
    '/Users/test/.panetide/desktop/environment',
  )
  await shot(page, 'environment-local')
  const toggle = detail.getByRole('button', { name: '环境状态', exact: true })
  const refresh = detail.getByRole('button', { name: '重新检测', exact: true })
  await expect(refresh).toHaveCount(0)
  await detail.getByRole('button', { name: '环境状态说明' }).click()
  await expect(toggle).toHaveAttribute('aria-expanded', 'false')
  await detail.locator('.runtime-panel .passed').click({ force: true })
  await expect(toggle).toHaveAttribute('aria-expanded', 'true')
  await expect(refresh).toBeVisible()
  await expect(detail.locator('.runtime-more')).toContainText('24.24.0')
  await expect(detail.locator('.runtime-more')).not.toContainText('Codex')
  await detail
    .locator('.env-setup .fold-region')
    .evaluate((el) => Promise.all(el.getAnimations().map((a) => a.finished)))
  await detail.getByRole('button', { name: 'Node.js说明' }).hover()
  await expect(page.getByRole('tooltip')).toContainText('~/.panetide/toolchain/node')
  await shot(page, 'components-local')
  await toggle.click()
  await toggle.click()
  expect(await page.evaluate(() => (window as any).environmentChecks.length)).toBe(1)
  await page.getByRole('button', { name: '返回设备管理', exact: true }).click()
  await page.locator('.welcome-add').click()
  await page.locator('.quick-host:enabled').first().click()
  await leaveSettings(page)
  await page.getByRole('button', { name: '设备管理', exact: true }).click()
  await page.locator('.server-name').first().click()
  await page.getByRole('button', { name: '环境状态', exact: true }).click()
  await expect(page.locator('.runtime-more')).toContainText('工作区执行组件')
  await expect(page.locator('.runtime-more')).toContainText('3.12.6')
  await page.mouse.move(30, 250)
  const panel = page.locator('.runtime-panel')
  await expect(panel.locator('.runtime-more')).not.toContainText(/Codex|登录/)
  await expect(panel.locator('.runtime-more .setting-line').first()).toHaveCSS('height', '33px')
  await expect(panel.locator('.runtime-recheck')).toHaveAttribute('data-hint', '重新检测')
  await shot(page, 'components-server')
})
test('environment conflicts can be fixed at the reported directory before download', async ({
  page,
}) => {
  await mockIpc(page)
  await page.addInitScript(() => {
    const w = window as any
    w.environmentConflict = true
    w.needNode = true
  })
  await page.goto('/')
  await page.locator('.welcome-local').click()
  const button = (name: string) => page.getByRole('button', { name, exact: true })
  await button('添加 Agent').click()
  await button('添加 Qoder CN').click()
  await button('下载并授权 Qoder CN').click()
  await expect(button('下载并授权')).toBeDisabled()
  await expect(page.locator('.install-issue')).toContainText('运行环境目录不可用')
  await expect(button('选择环境位置')).toHaveAttribute('aria-invalid', 'true')
  await shot(page, 'env-conflict')
  await button('选择环境位置').click()
  await page.locator('.folder-picker').getByText('Runtimes', { exact: true }).click()
  await button('选择').click()
  await expect(button('下载并授权')).toBeEnabled()
  await expect(page.locator('.install-issue')).toHaveCount(0)
  await button('下载并授权').click()
  await expect(page.locator('.xterm')).toBeVisible()
  expect(
    await page.evaluate(
      () => (window as any).setupCalls.find((v: any) => v.action === 'install').environment,
    ),
  ).toMatch(/\/Runtimes$/)
})
test('a background download failure retains the selected folder, preserves diagnostics and still allows linking', async ({
  page,
}) => {
  await mockIpc(page)
  await page.goto('/')
  await page.locator('.welcome-local').click()
  const button = (name: string) => page.getByRole('button', { name, exact: true })
  await button('添加 Agent').click()
  await button('添加 Codex').click()
  await button('下载并授权 Codex').click()
  await button('选择安装位置').click()
  await page.locator('.folder-picker').getByText('Apps', { exact: true }).click()
  await button('选择').click()
  await page.evaluate(() => {
    const w = window as any
    w.holdInstall = true
    w.failedLate =
      '下载超时（curl 28）\nAuthorization: Bearer not-for-ui\nhttps://user:not-for-ui@example.org/file?q=not-for-ui'
  })
  await button('下载并授权').click()
  await expect(page.locator('progress')).toHaveCount(1)
  await page.locator('.catalog-header').getByText('关闭').click()
  await page.evaluate(() => (window as any).finishDownload())
  await expect(button('添加 Codex')).toBeVisible()
  await page.getByText('安装失败 ›', { exact: true }).click()
  await expect(button('选择安装位置')).toContainText('/Apps/')
  await button('查看详细信息').click()
  await expect(page.locator('.failure-details')).toContainText('下载安装包')
  await expect(page.locator('.failure-details')).toContainText('Authorization: Bearer not-for-ui')
  await expect(page.locator('.toast')).toHaveCount(0)
  await shot(page, 'download-failure')
  await button('更换 Agent').click()
  await button('添加 Codex').click()
  await expect(button('关联已有应用 Codex')).toBeVisible()
})

test('download progress and cancellation are accessible inside the active preview', async ({ page }) => {
  await connect(page)
  await page.locator('.nav-actions button').first().click()
  await startChat(page)
  await page.evaluate(() => {
    const w = window as any
    w.slowDownload = true
    w.emitChat({
      type: 'item',
      id: 'download',
      kind: 'agentMessage',
      turnId: 'file',
      text: '[实验记录](notes/report.md)',
    })
  })
  await page.locator('.pt-path').first().click()
  const dialog = page.locator('.document-preview')
  await dialog.getByRole('button', { name: '下载到本机' }).click()
  await expect(dialog.locator('progress')).toHaveAttribute('value', '524288')
  await expect(dialog.getByText('512.0 KB / 2.0 MB')).toBeVisible()
  await shot(page, 'transfer-cancel')
  await dialog.getByRole('button', { name: '取消传输' }).click()
  await expect(dialog.locator('progress')).toHaveCount(0)
  await expect(dialog.locator('pre')).toContainText('preview-only')
  expect(
    await page.evaluate(() => {
      const w = window as any
      return w.lastCancel === w.documentCalls.at(-1).transfer && w.documentCalls.at(-1).stamp === 'test'
    }),
  ).toBe(true)
  await expect(dialog).not.toContainText('已取消')
})

test('a failed dependency install keeps the selected application and allows another runtime directory', async ({
  page,
}) => {
  await mockIpc(page)
  await page.goto('/')
  await page.locator('.welcome-local').click()
  const button = (name: string) => page.getByRole('button', { name, exact: true })
  await button('添加 Agent').click()
  await button('添加 Codex').click()
  await button('关联已有应用 Codex').click()
  await expect(page.locator('.folder-picker')).toBeVisible()
  await page.evaluate(() => {
    Object.assign(window, {
      missingTools: ['Node.js'],
      runtimeFault: '安装目录不可写，请更换位置。\nAuthorization: Bearer not-for-ui',
    })
  })
  await button('选择').click()
  await page
    .locator('.program-results')
    .getByText(/ChatGPT.app/)
    .click()
  const feedback = page.locator('.agent-install')
  await expect(feedback.getByRole('alert')).toContainText('安装目录不可写')
  await expect(button('选择环境位置')).toHaveAttribute('aria-invalid', 'true')
  await button('查看详细信息').click()
  await expect(feedback).toContainText('配置运行环境')
  await expect(feedback).toContainText('Authorization: Bearer not-for-ui')
  await shot(page, 'association-failure')
  await button('选择环境位置').click()
  await page.locator('.folder-picker').getByText('Runtimes', { exact: true }).click()
  await button('选择').click()
  await button('安装并继续').click()
  await expect(page.locator('.agent-line')).toHaveAttribute('data-hint', /ChatGPT\.app/)
  const last = await page.evaluate(() => (window as any).environmentChecks.at(-1))
  expect(last.confirm.directory).toBe('/Users/test/Runtimes')
  expect(last.program).toContain('ChatGPT.app')
  expect(last.kind).toBe('codex')
})

for (const relayed of [false, true])
  test(
    'a relative link on ' +
      (relayed ? 'a shared SSH channel' : 'a remote personal device') +
      ' shows its actual source and opens only on request',
    async ({ page }) => {
      await mockIpc(page)
      await page.addInitScript((via) => {
        const w = window as any
        w.stations = [
          {
            id: 'peer',
            personal: true,
            name: 'Studio',
            online: true,
            platform: 'macos',
            cpu: 'aarch64',
            capabilities: [],
            agents: [
              {
                kind: 'codex',
                name: via ? 'Codex · devbox' : 'Codex',
                key: via ? 'ssh:70cf890b-90bc-4607-aa98-d8cdffe624cf' : 'agent',
                version: '0.180.0',
                problem: '',
                path: '',
              },
            ],
          },
        ]
      }, relayed)
      await page.goto('/')
      await page.getByLabel('选择 Agent 新建对话').click()
      await page.locator('.agent-options [role=group]').getByText(/Codex/).first().click()
      await startChat(page)
      await page.evaluate(() =>
        (window as any).emitChat({
          type: 'item',
          id: 'doc',
          kind: 'agentMessage',
          turnId: 'docs',
          text: '[分析结果](reports/report.md:21:2)',
        }),
      )
      const link = page.locator('.pt-path').first()
      await link.hover()
      const location = relayed ? 'devbox' : 'Studio'
      await expect(page.locator('.pt-file-hint strong')).toHaveText(location)
      await expect(page.locator('.pt-file-hint')).toContainText('reports/report.md:21:2')
      expect(await page.evaluate(() => (window as any).documentCalls || [])).toHaveLength(0)
      await shot(page, relayed ? 'file-via-ssh' : 'file-via-device')
      await link.click({ button: 'right' })
      await expect(page.getByRole('menuitem', { name: '在 Finder 中显示' })).toHaveCount(0)
      await page.getByRole('menuitem', { name: '快速查看' }).click()
      await expect(page.locator('.document-preview pre')).toHaveText('preview-only')
      await expect(page.locator('.document-preview')).toContainText(location)
      expect(await page.evaluate(() => (window as any).documentCalls)).toMatchObject([
        { path: 'reports/report.md', action: 'read' },
      ])
    },
  )

test('working jump stays above Persistent in all themes and preserves Markdown layout', async ({
  page,
}) => {
  test.setTimeout(48000)
  await connect(page)
  await page.locator('.nav-actions button').first().click()
  await startChat(page)
  await page.locator('.pane.active .thread-main .model-trigger').click()
  await page.locator('.persistent').click()
  await page.keyboard.press('Escape')
  await page.evaluate(() => {
    const w = window as any
    w.emitChat({ type: 'item', kind: 'userMessage', id: 'u', turnId: 'long', text: '检查项目中的文件' })
    w.emitChat({
      type: 'item',
      kind: 'agentMessage',
      id: 'm',
      turnId: 'long',
      text:
        '## 项目检查\n\n- [x] 读取配置\n- [ ] 检查工作区\n\n[项目文件](project/example.ts:14:2)\n\n| 项目 | 结果 |\n|---|---|\n| 格式 | ✅ |\n| 类型 | ✅ |\n\n' +
        '### 工作区\n\n远端项目的相对路径应指向同一份文件。接下来会检查目录中的其他引用。\n\n' +
        Array.from({ length: 18 }, (_, n) => '- 检查参考文件 ' + (n + 1)).join('\n'),
    })
    w.emitChat({ type: 'working', turnId: 'long', elapsedMs: 81000 })
  })
  const jump = page.getByLabel('回到最新消息')
  const status = page.locator('.pt-persistent')
  const log = page.locator('.thread-main .thread-log')
  const paints = new Set<string>()
  for (const [i, name] of ['浅色', '深色', '晨雾', '星云', '潮汐'].entries()) {
    await page.getByRole('button', { name: '外观设置', exact: true }).first().click()
    await page.locator('.themes button').getByText(name, { exact: true }).click()
    await page.keyboard.press('Escape')
    await expect(status).toBeVisible()
    await log.evaluate((e) => (e.scrollTop = 0))
    await expect(jump.locator('.pt-latest-dots')).toBeVisible()
    await expect(log.locator('.task-list-item input:checked')).toHaveCount(1)
    const table = log.locator('table')
    const bounds = await table.boundingBox(),
      frame = await log.boundingBox()
    expect(bounds!.x).toBeGreaterThan(frame!.x)
    expect(bounds!.x + bounds!.width).toBeLessThan(frame!.x + frame!.width)
    const t = await status.boundingBox(),
      btn = await jump.boundingBox()
    expect(t!.y - btn!.y - btn!.height).toBeGreaterThanOrEqual(7)
    expect(t!.y - btn!.y - btn!.height).toBeLessThan(30)
    paints.add(await log.locator('.pt-path').evaluate((e) => getComputedStyle(e).color))
    await page.mouse.move(30, 135)
    const pane = await page.locator('.pane.active').boundingBox()
    await shot(page, 'theme-chat-' + i, pane!)
  }
  expect(paints.size).toBeGreaterThanOrEqual(4)
  await page.emulateMedia({ reducedMotion: 'reduce' })
  expect(
    await jump
      .locator('.pt-latest-dots i')
      .first()
      .evaluate((e) => e.getAnimations().length),
  ).toBe(0)
  await jump.click()
  await expect(jump).toHaveCount(0)
})

test('first ACP draft uses the registered menu before sending, including after restart', async ({
  page,
}) => {
  await connect(page)
  await page.evaluate(() => {
    const c = JSON.parse(sessionStorage.mockConnection)
    c.profile.instances = { 'Qoder:/tools/qoder': 'q', 'Antigravity:/tools/agy': 'a' }
    sessionStorage.mockConnection = JSON.stringify(c)
  })
  await page.addInitScript(() => {
    const field = (key: string, labels: string[]) => ({
      key: 'option:' + key,
      field: key,
      value: labels[0],
      choices: labels.map((value) => ({ value, label: value })),
    })
    const menu = (...fields: any[]) => ({ caps: { images: true }, controls: { saving: false, fields } })
    ;(window as any).menus = {
      q: menu(field('permission', ['default', 'acceptEdits']), field('model', ['Auto', 'Qwen', 'Fast'])),
      a: menu(
        { ...field('mode', ['default', 'plan', 'accept_edits']), combined: true },
        field('model', ['Gemini Helium', 'Gemini Hydrogen']),
        field('effort', ['medium', 'high']),
      ),
    }
    ;(window as any).menus.q.controls.perModel = [
      { model: 'Qwen', fields: [field('effort', ['xhigh', 'high', 'low', 'none'])] },
    ]
  })
  await page.reload()
  for (const [name, model, other] of [
    ['Qoder CN', 'Auto', 'Qwen'],
    ['Antigravity', 'Gemini Helium', 'Gemini Hydrogen'],
  ]) {
    await page.getByLabel('选择 Agent 新建对话').click()
    await page.locator('.agent-options [role=group]').getByText(name).first().click()
    const row = page.locator('.pane.active .new-chat .pt-toolbar')
    const policy = row.locator('.permission-button')
    await expect(policy).toHaveText('默认权限')
    await policy.click()
    await expect(page.locator('.pt-agent-options')).toContainText('自动接受编辑')
    await shot(page, 'policy-' + name, { x: 340, y: 380, width: 560, height: 430 })
    await page.keyboard.press('Escape')
    await expect(row.locator('.model-trigger')).toContainText(model)
    await row.locator('.model-trigger').click()
    if (name === 'Antigravity') await page.getByRole('button', { name: model, exact: true }).click()
    await expect(page.getByText(other, { exact: true })).toBeVisible()
    await shot(page, 'draft-' + name, { x: 380, y: 340, width: 870, height: 480 })
    if (name === 'Qoder CN') {
      await page.getByText(other, { exact: true }).click()
      const effort = page.getByRole('slider', { name: '思考强度' })
      await expect(effort).toHaveAttribute('aria-valuetext', '极高')
      await effort.press('ArrowLeft')
      await expect(row.locator('.model-trigger em')).toHaveText('高')
      await shot(page, 'draft-qoder-effort', { x: 380, y: 340, width: 870, height: 480 })
      await page.locator('.model-name').click()
      await page.locator('.model-option').filter({ hasText: 'Fast' }).click()
      await expect(row.locator('.model-trigger')).toHaveText('Fast')
      await row.locator('.model-trigger').click()
      await expect(page.locator('.model-options')).toBeVisible()
      await expect(effort).toHaveCount(0)
    }
    await page.keyboard.press('Escape')
    expect(await page.evaluate(() => (window as any).stats.attach)).toBe(0)
    expect(await page.evaluate(() => (window as any).acpDraftCalls)).toBe(2)
  }
  await page.reload()
  await expect(page.locator('.pane.active .new-chat .model-trigger')).toContainText('Gemini Helium')
  expect(await page.evaluate(() => (window as any).acpDraftCalls || 0)).toBe(0)
})

test('the current allowance survives missed refreshes, keeps cached colors and shows the last observation time', async ({
  page,
}) => {
  await page.clock.install()
  await connect(page)
  const row = page.locator('.quota-strip').first()
  const detail = page.locator('.quota-detail')
  await expect(row).toBeVisible()
  await row.hover()
  await expect(detail).toContainText('43%')
  const label = () =>
    row
      .locator('i')
      .first()
      .evaluate((el) => getComputedStyle(el).backgroundImage)
  const normal = await label()
  await page.evaluate(() => {
    ;(window as any).quotaData = { email: 'alex@example.com' }
  })
  await page.clock.fastForward(305000)
  await expect.poll(() => page.evaluate(() => (window as any).quotaLookups)).toBeGreaterThan(1)
  await expect(detail).toContainText('5 分钟前更新')
  await expect(detail.locator('.quota-limit')).toHaveCount(2)
  expect(await label()).toBe(normal)
  await page.evaluate(() => {
    ;(window as any).quotaData = {}
  })
  await page.clock.fastForward(26 * 60000)
  await expect(detail).toContainText('31 分钟前更新')
  await expect(detail).not.toContainText(/暂未更新/)
  await shot(page, 'older-allowance')
  await page.clock.fastForward(50 * 60000)
  await expect(row.locator('.quota-track')).toHaveCount(2)
  await expect(detail.locator('.quota-limit')).toHaveCount(2)
  await expect(detail.locator('footer')).toHaveText('1 小时前更新')
  await expect(detail).not.toContainText('等待更新')
  await page.clock.fastForward(280000000)
  await expect(detail.locator('footer')).toHaveText('3 天前更新')
  await expect(detail).toContainText('43%')
  expect(await label()).toBe(normal)
})

test('SSH host and Mac relay share one program and one quota query per installation', async ({
  page,
}) => {
  await mockIpc(page)
  await page.addInitScript(() => {
    const w = window as any
    const codex = '00000000-0000-4000-a000-000000000005'
    const antigravity = '00000000-0000-4000-a000-000000000006'
    w.mockInstances = {
      'host/Codex:/usr/bin/codex': codex,
      'host/Antigravity:/opt/antigravity': antigravity,
    }
    const agents = [codex, antigravity].map((id, i) => ({
      key: 'ssh:' + id,
      kind: i ? 'antigravity' : 'codex',
      name: (i ? 'Antigravity' : 'Codex') + ' · devbox',
      path: '',
      problem: '',
      version: '',
    }))
    w.stations = [
      {
        id: 'peer',
        name: 'Mac mini',
        platform: 'macos',
        cpu: 'aarch64',
        agents,
        personal: true,
        online: true,
        capabilities: [],
      },
    ]
    w.deviceMeters = Object.fromEntries(
      agents.map((a) => [a.key, { meters: [{ period: 'week', remaining: 52 }] }]),
    )
    w.quotaData = { meters: [{ period: 'week', remaining: 52 }] }
  })
  await page.goto('/')
  await page.locator('.welcome-add').click()
  await page.locator('.quick-host:enabled').first().click()
  await leaveSettings(page)
  await expect.poll(() => page.evaluate(() => (window as any).quotaLookups)).toBe(2)
  await expect(page.locator('.quota-strip')).toHaveCount(2)
  await page.locator('.quota-strip').first().hover()
  await expect(page.locator('.quota-detail')).not.toContainText('经 Mac mini')
  await page.mouse.move(600, 330)
  await page.getByRole('button', { name: '选择 Agent 新建对话' }).click()
  await expect(page.locator('.agent-options [role=group] [role=menuitem]')).toHaveCount(2)
  await shot(page, 'one-route-per-agent')
  await page.keyboard.press('Escape')
  await page.getByRole('button', { name: '设备管理', exact: true }).click()
  await page.locator('.server-name').first().click()
  await page.getByRole('button', { name: '断开连接', exact: true }).click()
  await expect(page.locator('.quota-strip')).toHaveCount(2)
  await page.locator('.quota-strip').first().hover()
  await expect(page.locator('.quota-detail')).not.toContainText('经 Mac mini')
  await expect(page.locator('.quota-detail')).toContainText('devbox')
})

test('reading controls persist, the smaller screen stays contained and resets are scoped', async ({
  page,
}) => {
  await connect(page)
  await page.setViewportSize({ width: 800, height: 620 })
  await page.getByText('外观设置', { exact: true }).first().click()
  const choose = (group: string, label: string) =>
    page.getByRole('group', { name: group }).getByRole('button', { name: label, exact: true }).click()
  await choose('背景样式', '壁纸')
  await page.locator('.backgrounds [data-hint="深海"]').click()
  await page.locator('.themes button').last().hover()
  await expect(page.locator('.theme-preview')).toHaveAttribute('data-sample', 'ocean')
  await expect(page.locator('html')).toHaveAttribute('data-theme', 'gpt-light')
  await page.locator('.themes button').nth(2).click()
  await expect(page.locator('.theme-preview')).toHaveAttribute('data-scene', '1')
  await page.getByLabel('增大聊天字号').click()
  await choose('行间距', '宽松')
  await choose('正文宽度', '宽屏')
  await choose('侧栏密度', '紧凑')
  const css = () =>
    page
      .locator('html')
      .evaluate((n) =>
        ['--chat-size', '--chat-line', '--chat-width', '--row-h'].map((v) =>
          getComputedStyle(n).getPropertyValue(v).trim(),
        ),
      )
  await expect.poll(css).toEqual(['15px', '28px', '912px', '27px'])
  const settings = page.locator('.settings')
  const fonts = page.getByText('代码与终端字体', { exact: true })
  await fonts.scrollIntoViewIfNeeded()
  await shot(page, 'look-narrow')
  const offset = await settings.evaluate((n) => n.scrollTop)
  await fonts.click()
  await expect(page.locator('.type-sample')).toBeVisible()
  await page.keyboard.press('Escape')
  await expect(fonts).toBeVisible()
  await expect.poll(() => settings.evaluate((n) => n.scrollTop)).toBeCloseTo(offset, 0)
  expect(await settings.evaluate((el) => el.scrollWidth - el.clientWidth)).toBeLessThan(2)
  await page.reload()
  await expect.poll(css).toEqual(['15px', '28px', '912px', '27px'])
  await expect(page.locator('html')).toHaveAttribute('data-theme', 'dawn')
  if (!(await settings.isVisible())) await page.getByText('外观设置', { exact: true }).first().click()
  await expect(page.locator('.theme-preview')).toHaveAttribute('data-scene', '1')
  await page.getByLabel('重置文字与排版').click()
  await expect.poll(css).toEqual(['14px', '22.75px', '768px', '27px'])
  await expect(page.getByLabel('重置文字与排版')).toHaveCount(0)
  await page.getByLabel('重置界面').click()
  await expect.poll(css).toEqual(['14px', '22.75px', '768px', '31px'])
  await page.getByLabel('重置背景').click()
  await expect(page.locator('.theme-preview')).toHaveAttribute('data-scene', '2')
  await page.getByRole('button', { name: '恢复默认', exact: true }).click()
  await expect(page.locator('html')).toHaveAttribute('data-theme', 'gpt-light')
})
for (const platform of ['windows', 'linux']) {
  test(platform + ' compact split menu expands only on the local modifier', async ({ page }) => {
    await page.addInitScript((platform) => {
      ;(window as any).desktopPlatform = platform
    }, platform)
    await connect(page)
    await page.setViewportSize({ width: 780, height: 605 })
    await page.locator('[data-chat=chat0]').first().click()
    await page.getByLabel('对话操作').click()
    await page.getByRole('menuitem', { name: '新建分屏' }).hover()
    const sub = page.locator('.split-options')
    const rows = sub.locator('[role=menuitem]')
    await expect(rows.locator('span')).toHaveText([
      '在左侧新建',
      '在右侧新建',
      '在上方新建',
      '在下方新建',
    ])
    await expect(sub.locator('kbd').first()).toHaveCSS('display', 'none')
    const width = await sub.evaluate((el) => el.clientWidth)
    expect(width).toBeLessThan(140)
    await shot(page, 'split-' + platform)
    await page.keyboard.down('Control')
    await page.keyboard.down('Alt')
    await expect(sub.locator('kbd').first()).toBeVisible()
    await expect(sub.locator('kbd').first()).toHaveText('Ctrl+Alt+←')
    await expect.poll(() => sub.evaluate((el) => el.clientWidth)).toBeGreaterThan(width)
    await shot(page, 'split-' + platform + '-held')
    expect(
      await rows.evaluateAll((items) =>
        items.every(
          (e) =>
            e.clientHeight <= 36 &&
            e.scrollWidth <= e.clientWidth &&
            e.getBoundingClientRect().left >= 0 &&
            e.getBoundingClientRect().right <= innerWidth,
        ),
      ),
    ).toBe(true)
    await page.keyboard.up('Alt')
    await page.keyboard.up('Control')
    await expect.poll(() => sub.evaluate((el) => el.clientWidth)).toBe(width)
    await page.keyboard.press('Escape')
    await page.keyboard.press('Escape')
    if (platform === 'linux') {
      await page.getByText('外观设置', { exact: true }).first().click()
      await expect(page.getByRole('button', { name: '半透明' })).toBeVisible()
    }
  })
}

test('mixed tools keep one open work group from execution through completion', async ({ page }) => {
  await connect(page)
  await page.locator('.nav-actions button').first().click()
  await startChat(page)
  await page.evaluate(() => {
    const emit = (window as any).emitChat
    for (const item of [
      { id: 'q', kind: 'userMessage', text: '检查源码' },
      {
        id: 'phase',
        kind: 'dynamicToolCall',
        action: 'update_running_summary',
        toolInput: JSON.stringify({ labels: ['正在检查源码', '已检查源码'] }),
        text: 'update_running_summary',
      },
      { id: 'cmd', kind: 'commandExecution', text: 'pwd', output: '/tmp' },
      {
        id: 'read',
        kind: 'mcpToolCall',
        action: 'read',
        text: 'Read /tmp/test/example.ts',
        output: 'ok',
        status: 'inProgress',
      },
    ])
      emit({ type: 'item', turnId: 'mix', status: 'completed', ...item })
  })
  const group = page.getByRole('button', { name: '正在检查源码' })
  await group.click()
  await expect(page.getByText('已运行 pwd', { exact: true })).toBeVisible()
  await page.evaluate(() => {
    const emit = (window as any).emitChat
    emit({
      type: 'item',
      turnId: 'mix',
      id: 'read',
      kind: 'mcpToolCall',
      action: 'read',
      text: 'Read /tmp/test/example.ts',
      output: 'ok',
      status: 'completed',
    })
    emit({ type: 'item', turnId: 'mix', id: 'end', kind: 'turnEnd', text: '', status: 'completed' })
  })
  await expect(page.getByRole('button', { name: '已检查源码' })).toHaveAttribute('aria-expanded', 'true')
  await expect(page.getByRole('button', { name: 'example.ts', exact: true })).toBeVisible()
  await expect(page.locator('.pt-run')).toHaveCount(1)
  await expect(page.locator('.pt-run .pt-run')).toHaveCount(0)
})

test('only the final reply owns the assistant actions and completion time', async ({ page }) => {
  await connect(page)
  await page.locator('.nav-actions button').first().click()
  await startChat(page)
  await page.evaluate(() => {
    const emit = (window as any).emitChat
    for (const [id, kind, phase, text] of [
      ['q', 'userMessage', '', '检查'],
      ['intro', 'agentMessage', 'commentary', '先检查代码'],
      ['cmd', 'commandExecution', '', 'pwd'],
      ['note', 'agentMessage', '', '找到相关文件'],
      ['partial', 'agentMessage', 'partial_answer', '继续核对'],
      ['final', 'agentMessage', 'final_answer', '检查完成'],
      ['end', 'turnEnd', '', ''],
    ])
      emit({
        type: 'item',
        turnId: 'actions',
        id,
        kind,
        phase: phase || undefined,
        text,
        status: 'completed',
        completedAt: 1700000000000,
      })
  })
  const replies = page.locator('.pt-response')
  await expect(replies).toHaveCount(4)
  await expect(replies.locator('.pt-message-actions')).toHaveCount(1)
  await expect(replies.last().locator('.pt-message-actions time')).toHaveCount(1)
  await expect(replies.last().locator('.pt-message-actions button').first()).toBeVisible()
})

test('remote command group has one visible guide and distinct inline previews', async ({ page }) => {
  await connect(page)
  await page.locator('.nav-actions button').first().click()
  await startChat(page)
  await page.evaluate(() => {
    const emit = (window as any).emitChat
    const add = (id: string, kind: string, text: string) =>
      emit({ id, kind, text, type: 'item', turnId: 'remote', status: 'completed' })
    add('q', 'userMessage', '看看这两个有什么区别')
    add('intro', 'agentMessage', '先核对两处目录的安装信息。')
    add(
      'dir',
      'commandExecution',
      "pt @LAPTOP '[Console]::OutputEncoding=[Text.Encoding]::UTF8; Get-ChildItem D:\\Study\\Mathematica'",
    )
    add('reg', 'commandExecution', 'pt @LAPTOP run "Get-ItemProperty HKLM:\\Software\\Wolfram"')
    add('answer', 'agentMessage', '**检查完成**。两个目录指向不同的安装位置。')
    add('end', 'turnEnd', '')
  })
  const header = page.getByRole('button', { name: '已运行 2 条命令' })
  await header.click()
  const steps = page.locator('.pt-run')
  await expect(steps).toHaveCount(1)
  await expect(steps).toHaveCSS('border-left-width', '1px')
  const labels = steps.locator('.pt-fold > button:first-child')
  await expect(labels).toHaveCount(2)
  await expect(labels.first()).toContainText('已运行 [Console]::OutputEncoding')
  await expect(labels.last()).toContainText('已运行 Get-ItemProperty')
  expect((await labels.first().boundingBox())!.x - (await header.boundingBox())!.x).toBeGreaterThan(16)
  await labels.first().click()
  await expect(steps.locator('.pt-command')).toContainText('pt @LAPTOP')
  await expect(steps.locator('footer')).toHaveText('成功')
  await page.mouse.move(1, 1)
  if (process.env.PT_REVIEW)
    await page
      .locator('.pt-turn')
      .last()
      .screenshot({ path: process.env.PT_REVIEW + '/remote-' + test.info().project.name + '.png' })
  const search = page.getByLabel('搜索聊天', { exact: true }).first()
  await expect(search).not.toHaveAttribute('title')
  await search.hover()
  await expect(page.locator('.ui-hint')).toHaveText('搜索聊天')
  await page.mouse.move(1, 1)
  await expect(page.locator('.ui-hint')).toHaveCount(0)
})

test('full window PowerShell summaries preserve the command', async ({ page }) => {
  await page.setViewportSize({ width: 1513, height: 1037 })
  await connect(page)
  await page.locator('.nav-actions button').first().click()
  await startChat(page)
  await page.evaluate(() => {
    const emit = (window as any).emitChat
    const add = (id: string, kind: string, text: string) =>
      emit({ id, kind, text, type: 'item', turnId: 'script', status: 'completed' })
    add(
      'q',
      'userMessage',
      'MYPC\\StudyMathematica 19.48 GB — 全盘最大单体。MYPC 下同时还有 Mathematica，怀疑是旧版本或安装资料堆积。\n\n看看这两个有什么区别',
    )
    add(
      'a',
      'commandExecution',
      'pt @LAPTOP \'[Console]::OutputEncoding=[Text.Encoding]::UTF8; foreach ($t in @("MYPC\\StudyMathematica","MYPC\\Mathematica")) { Write-Output ("##### " + $t); Get-ChildItem $t }\'',
    )
    add('note', 'agentMessage', '区别很清楚，而且是个好消息。')
    add(
      'b',
      'commandExecution',
      'pt @LAPTOP \'Write-Output "##### 已安装的 Wolfram/Mathematica 程序"; Get-ItemProperty HKLM:\\SOFTWARE\\Wolfram\'',
    )
    add(
      'c',
      'commandExecution',
      'pt @LAPTOP \'Write-Output "##### StudyMathematica\\en-us1 顶层"; Get-ChildItem D:\\MYPC\\StudyMathematica\\en-us1\'',
    )
    add(
      'answer',
      'agentMessage',
      '查清了，我之前的猜测要修正一半：\x60StudyMathematica\x60 不是纯安装包堆积，它里面装着**正在使用的程序本体**。\n\n### 关键发现\n\n注册表里 Wolfram Mathematica 13 的 \x60InstallLocation\x60 指向 \x60D:\\MYPC\\StudyMathematica\\13.0\x60。\n\n### 两个目录的真实区别\n\n|内容|大小|性质|\n|---|---|---|\n|\x6013.0\x60|5.32 GB|程序|\n|\x60Mathematica 13.0.rar\x60|6.53 GB|安装包压缩档|',
    )
    add('end', 'turnEnd', '')
  })
  await page.getByRole('button', { name: '已运行 2 条命令' }).click()
  const steps = page.locator('.pt-run')
  await expect(steps.locator('xpath=ancestor::*[contains(@class,"fold-region")][1]')).toHaveCSS(
    'opacity',
    '1',
  )
  await page.evaluate(async () => {
    await document.fonts.ready
  })
  await expect(steps).toHaveCSS('gap', '12px')
  const label = steps.locator('.pt-fold > button').first()
  await expect(label).toHaveCSS('font-size', '14px')
  await expect(label.locator('svg').first()).toHaveCSS('width', '16px')
  await expect(label.locator('svg').last()).toHaveCSS('opacity', '0')
  await label.hover()
  await expect(label.locator('svg').last()).toHaveCSS('opacity', '1')
  await label.click()
  await page.mouse.move(2, 2)
  await expect(label.locator('svg').last()).toHaveCSS('opacity', '1')
  await label.click()
  await expect(steps).toContainText('Get-ItemProperty HKLM:')
  await expect(steps).toContainText('Write-Output')
  await expect(page.locator('.pt-turn')).toContainText('foreach')
  await page.mouse.move(2, 2)
  await page.waitForTimeout(280)
  if (process.env.PT_REVIEW)
    await page.screenshot({ path: process.env.PT_REVIEW + '/full-' + test.info().project.name + '.png' })
})
