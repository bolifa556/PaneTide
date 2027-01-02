import { dockRight } from './dockRight'
import { readFileSync } from 'node:fs'
import { test, expect, type Page } from '@playwright/test'
import { leaveSettings, mockIpc, startChat } from './ipc'
test.beforeEach(async ({ page }) => {
  await mockIpc(page)
  await page.goto('/')
  await expect(page.locator('.welcome-add')).toBeVisible()
})
async function shot(page: Page, name: string) {
  if (process.env.PANETIDE_TEST_SHOTS && test.info().project.name === 'mac-webkit') {
    await page.waitForTimeout(320)
    await page.screenshot({ path: process.env.PANETIDE_TEST_SHOTS + '/peer-' + name + '.png' })
  }
}
async function account(page: Page, first: boolean) {
  if (first) await page.locator('.welcome-add').click()
  else {
    await page.getByRole('button', { name: '设备管理', exact: true }).click()
    await page.getByText('添加服务器').click()
  }
  await page.locator('.quick-host:enabled').first().click()
  await leaveSettings(page)
  await expect(page.locator('.agent-picker')).toHaveCount(0)
}
test('local workspace is useful without SSH and survives a reload', async ({ page }) => {
  await shot(page, 'home')
  await page.getByText('插件管理').click()
  await page.getByLabel('安装终端控制').click()
  await expect(page.locator('[data-plugin=terminal] .plugin-go')).toBeVisible()
  await expect(page.locator('.link-indicator')).toHaveCount(0)
  await page.getByRole('button', { name: '设备管理', exact: true }).click()
  await page.locator('.station-row').first().click()
  await page.getByLabel('编辑本机名称').click()
  await page.getByLabel('本机名称', { exact: true }).fill('书房 Mac')
  await page.getByLabel('保存本机名称').click()
  await page.reload()
  await expect(page.locator('.profile-nav')).not.toContainText('书房 Mac')
  await expect(page.locator('.welcome-add')).toBeVisible()
  expect(await page.evaluate(() => (window as any).stats.attach)).toBe(0)
})
test('disconnecting the first server preserves the second and its board on restart', async ({
  page,
}) => {
  await account(page, true)
  await page.locator('[data-chat=chat0]').first().click()
  await account(page, false)
  const row = page.locator('[data-chat$="_chat0"]').first()
  await dockRight(page, row)
  await expect(page.locator('.pane')).toHaveCount(2)
  await page.getByRole('button', { name: '设备管理', exact: true }).click()
  await page.getByRole('button', { name: 'devbox', exact: true }).click()
  await page.getByLabel('重命名服务器').click()
  await page.getByLabel('服务器名称').fill('192.0.2.26')
  await page.getByLabel('服务器名称').press('Enter')
  await page.getByRole('button', { name: '断开连接' }).click()
  await expect(page.locator('.server-row').first()).toContainText('未连接')
  await leaveSettings(page)
  await expect(page.locator('#pane-chat0 .recovery-note')).toContainText('连接已断开')
  await expect(page.locator('.pane .termhost')).toHaveCount(2)
  await expect(page.locator('[data-chat=chat0]').first()).toBeVisible()
  await expect(page.locator('[data-chat=chat0] .chat-status')).toHaveCount(0)
  await shot(page, 'offline')
  await page.reload()
  await expect(page.locator('.offline-pane')).toHaveCount(1)
  await expect(page.locator('.pane:not(.offline-pane) .termhost')).toBeVisible()
  await expect(page.locator('.offline-pane > span')).toHaveText('192.0.2.26')
  await expect(page.locator('[data-chat=chat0]').first()).toBeVisible()
  await page.locator('[data-chat=chat0]').first().click()
  await expect(page.locator('#pane-chat0.offline-pane')).toContainText('连接已断开')
  await page.getByText('重新连接', { exact: true }).click()
  await expect(page.locator('.termhost')).toHaveCount(2)
})
test('server detail rescans without another login and auto-connect is independent', async ({ page }) => {
  await account(page, true)
  await page.getByRole('button', { name: '设备管理', exact: true }).click()
  await page.locator('.server-name').click()
  await shot(page, 'detail')
  await page.locator('.agent-line').first().click()
  await expect(page.locator('.agent-picker')).toHaveCount(0)
  await expect(page.locator('.agent-line').first()).not.toContainText('命令行程序')
  await expect(page.getByLabel('复制程序路径')).toBeVisible()
  await page.locator('.program-remove').click()
  await shot(page, 'agent-delete')
  await page.locator('.agent-actions').getByText('取消').click()
  await page.locator('.agent-line').first().click()
  await page.getByText('添加 Agent', { exact: true }).click()
  await page.getByRole('button', { name: '添加 Codex', exact: true }).click()
  await page.getByRole('button', { name: '关联已有应用 Codex', exact: true }).click()
  await page.getByRole('option', { name: 'codex', exact: true }).click()
  await shot(page, 'program-picker')
  await page.getByRole('button', { name: '取消', exact: true }).click()
  await page.getByLabel('返回设备详情').click()
  await expect(page.locator('.agent-line').first()).toHaveAttribute('data-hint', /\/usr\/bin\/codex/)
  await page.getByRole('switch', { name: '自动连接', exact: true }).click()
  await page.reload()
  await expect(page.locator('.server-row')).toContainText('未连接')
})
test('different connection settings and approvals use their own routes', async ({ page }) => {
  await account(page, true)
  await account(page, false)
  await page.getByRole('button', { name: '设备管理', exact: true }).click()
  await page.locator('.server-name').last().click()
  await page.locator('.profile-nav >button').first().click()
  await expect(page.locator('.personal')).toHaveCount(1)
  const slot = await page.evaluate(
    () => (window as any).routed.find((x: any) => x.cmd === 'login')?.slot,
  )
  expect(slot).toBeTruthy()
  await page.getByText('插件管理').click()
  await expect(page.locator('.access-head')).toHaveCount(0)
  await page.getByLabel('安装终端控制').click()
  await page.getByRole('button', { name: '设备管理', exact: true }).click()
  await page.locator('.server-name').last().click()
  await expect(page.getByLabel('允许访问个人设备')).toHaveCount(0)
  await expect(page.getByText('本机终端控制', { exact: true })).toHaveCount(0)
  if (await page.locator('.toast').isVisible()) await page.getByLabel('关闭提示').click()
  await shot(page, 'grant')
  await page.evaluate(
    (id) =>
      (window as any).emitPane('panetide-approval', {
        route: id,
        id: 'example',
        call: { chatId: 'chat0', tool: 'terminal_connect', args: {} },
        expires: Date.now() + 75000,
      }),
    slot,
  )
  await expect(page.locator('.approval,.tool-activity')).toHaveCount(0)
  await page.getByLabel('返回服务器列表').click()
  await page.locator('.server-name').first().click()
  await expect(page.getByLabel('允许访问个人设备')).toHaveCount(0)
  await expect(page.getByText('本机终端控制', { exact: true })).toHaveCount(0)

  await shot(page, 'access')
})

test('temporary badge routes to the right server and setup needs confirmation', async ({ page }) => {
  await account(page, true)
  await page.locator('[data-chat=chat0]').first().click()
  await expect(page.locator('.temporary')).toHaveCount(0)
  await page.getByRole('button', { name: '设备管理', exact: true }).click()
  await page.getByRole('button', { name: '添加服务器' }).click()
  await page.evaluate(() => {
    ;(window as any).direct = true
  })
  await page.locator('.quick-host:enabled').first().click()
  await expect(page.locator('.server-row').first()).toBeVisible()
  await page.locator('.server-row').filter({ hasText: '临时模式' }).click()
  await page.getByRole('button', { name: '添加 Agent', exact: true }).click()
  await page.getByLabel('程序路径').fill('/usr/bin/codex')
  await page.locator('.path-editor').getByRole('button', { name: '添加', exact: true }).click()
  await page.getByLabel('返回服务器列表').click()
  await leaveSettings(page)
  await page
    .locator('[data-chat]')
    .filter({ hasText: /^Codex$/ })
    .first()
    .click()
  const badge = page.locator('.pane.active .temporary')
  await expect(page.locator('.pane.active [aria-label="对话操作"] + .temporary')).toHaveCount(1)
  const tint = () => badge.evaluate((el) => getComputedStyle(el).backgroundColor)
  const initial = await tint()
  await badge.locator('.temporary-label').hover()
  await page.waitForTimeout(450)
  await expect(page.getByRole('tooltip')).toHaveCount(0)
  expect(await tint()).toBe(initial)
  await badge.getByLabel('临时模式说明').hover()
  await expect(page.getByRole('tooltip')).toContainText('设备管理 → work')
  expect(await tint()).toBe(initial)
  await shot(page, 'temporary')
  await badge.locator('.temporary-label').click()
  await expect(page.locator('.settings-title h1')).toHaveText('work')
  await expect(page.locator('.env-plan')).toHaveCount(0)
  await shot(page, 'environment')
  await page.getByText('安装环境', { exact: true }).click()
  await expect(page.locator('.env-code')).not.toBeVisible()
  await expect(page.getByLabel('选择环境位置')).toContainText('/home/studio/.panetide/environment')
  await expect(page.getByText('安装命令', { exact: true })).toHaveCount(0)
  await shot(page, 'confirm')
  expect(await page.evaluate(() => (window as any).installedBy)).toBeUndefined()
  await page.getByRole('button', { name: '取消', exact: true }).click()
  await expect(page.locator('.env-plan')).toHaveCount(0)
  await page.getByText('安装环境', { exact: true }).click()
  await page.getByLabel('选择环境位置').click()
  await page.locator('.folder-picker').getByText('Runtimes', { exact: true }).click()
  await page.getByRole('button', { name: '选择', exact: true }).click()
  await page.getByText('确认安装', { exact: true }).click()
  await expect(page.getByText('已就绪')).toBeVisible()
  expect(await page.evaluate(() => (window as any).installedEnvironment)).toBe('/home/studio/Runtimes')
  expect(await page.evaluate(() => (window as any).installedBy)).toBeTruthy()
  await page.getByText('连接完整工作区', { exact: true }).click()
  await expect(
    page.locator('.server-row').filter({ hasText: 'work' }).filter({ hasText: '已连接' }),
  ).toHaveCount(1)
  await expect(page.locator('.server-entry')).toHaveCount(0)
  await leaveSettings(page)
  await expect(badge).toBeVisible()
  expect(await page.evaluate(() => (window as any).stats.attach)).toBe(2)
})
test('temporary mode on narrow light splits and password-only sudo', async ({ page }) => {
  await account(page, true)
  await page.getByText('外观设置').click()
  await page.getByText('浅色', { exact: true }).click()
  await leaveSettings(page)
  await page.locator('[data-chat=chat0]').first().click()
  await page.getByRole('button', { name: '设备管理', exact: true }).click()
  await page.getByRole('button', { name: '添加服务器' }).click()
  await page.evaluate(() => {
    Object.assign(window, { direct: true, noSudo: true })
  })
  await page.locator('.quick-host:enabled').first().click()
  await expect(page.locator('.server-row').first()).toBeVisible()
  await page.locator('.server-row').filter({ hasText: '临时模式' }).click()
  await page.getByRole('button', { name: '添加 Agent', exact: true }).click()
  await page.getByLabel('程序路径').fill('/usr/bin/codex')
  await page.locator('.path-editor').getByRole('button', { name: '添加', exact: true }).click()
  await page.getByLabel('返回服务器列表').click()
  await leaveSettings(page)
  await page
    .locator('[data-chat]')
    .filter({ hasText: /^Codex$/ })
    .first()
    .click()
  await page.setViewportSize({ width: 870, height: 650 })
  await page.locator('.pane.active .handle').click({ button: 'right' })
  await page.getByRole('menuitem', { name: '新建分屏' }).hover()
  await page.getByRole('menuitem', { name: '在右侧新建' }).click()
  await startChat(page, false)
  await expect(page.locator('.pane .temporary')).toHaveCount(2)
  await page.locator('.pane.active .temporary-help').hover()
  await expect(page.getByRole('tooltip')).toBeVisible()
  await shot(page, 'light-split')
  await page.getByRole('button', { name: '设备管理', exact: true }).click()
  await page.locator('.server-name').last().click()
  await page.getByText('安装环境', { exact: true }).click()
  await page.getByText('确认安装', { exact: true }).click()
  await expect(page.getByRole('alert')).toContainText('需要管理员授权')
  await expect(page.locator('.env-code')).not.toContainText('sudo -n')
  await expect(page.locator('input[type=password]')).toHaveCount(0)
  await shot(page, 'light-error')
})
test('remote rows, sections and inspection explanations', async ({ page }) => {
  await account(page, true)
  await page.getByText('设备管理', { exact: true }).click()
  await shot(page, 'servers')
  await page.locator('.server-row').click({ position: { x: 255, y: 34 } })
  await expect(page.locator('.remote-group h3')).toHaveText([
    'SSH 连接',
    'Agent 列表',
    '运行环境',
    '数据与存储',
  ])
  await expect(page.locator('.remote-detail')).not.toContainText('入口账号')
  await expect(page.locator('.test-result .passed')).toHaveCount(1)
  await page.getByLabel('自动连接说明').hover()
  await expect(page.getByRole('tooltip')).toContainText('验证码')
  await shot(page, 'auto-connect')
  await expect(page.getByRole('switch', { name: '允许个人设备复用此连接' })).toHaveCount(0)
  for (const label of ['清理缓存', '移除启动组件']) {
    await page.locator('.storage').scrollIntoViewIfNeeded()
    await page.getByLabel(label + '说明').hover()
    await expect(page.getByRole('tooltip')).toContainText('聊天')
    await shot(page, label)
  }
  await page.getByLabel('环境状态说明').hover()
  await expect(page.getByRole('tooltip')).toContainText('工作区')
  await shot(page, 'checks')
  await page.getByRole('button', { name: '环境状态', exact: true }).click()
  await expect(page.locator('.runtime-more')).toContainText('工作目录')
  await page.getByLabel('运行环境位置说明').hover()
  await expect(page.getByRole('tooltip')).toContainText('安装')
  await shot(page, 'dependencies')
  await expect(page.getByLabel('重新检测运行环境')).toHaveCount(0)
  await expect(page.getByLabel('重新检测依赖')).toHaveCount(0)
  await page.getByText('添加 Agent', { exact: true }).click()
  await page.getByRole('button', { name: '添加 Codex', exact: true }).click()
  await page.getByRole('button', { name: '关联已有应用 Codex', exact: true }).click()
  await page.getByRole('option', { name: 'codex', exact: true }).first().click()
  await page.getByRole('button', { name: '选择', exact: true }).click()
  await expect(page.locator('.agent-line')).toHaveCount(2)
  await expect(page.locator('.agent-line').first()).toHaveAttribute('data-hint', /\/usr\/bin\/codex/)
  await expect.poll(() => page.evaluate(() => (window as any).registered?.path)).toBe('/home/dev/codex')
})

test('remote inspections survive a reconnect with the same runtime and skip offline hosts', async ({
  page,
}) => {
  await account(page, true)
  await page.getByText('设备管理', { exact: true }).click()
  await page.evaluate(() => {
    const w = window as any
    const api = w.__TAURI_INTERNALS__
    const invoke = api.invoke
    const now = Date.now
    w.elapsed = 0
    Date.now = () => now() + w.elapsed
    w.inspections = []
    api.invoke = (cmd: string, ...args: any[]) => {
      if (['available_agents', 'diagnose', 'environment_setup'].includes(cmd)) w.inspections.push(cmd)
      return invoke(cmd, ...args)
    }
  })
  for (let i = 0; i < 2; i++) {
    await page.locator('.server-name').click()
    await expect(page.locator('.test-result .passed')).toHaveCount(1)
    await page.evaluate(() => {
      ;(window as any).elapsed += 3600000
    })
    await page.getByLabel('返回服务器列表').click()
  }
  await page.locator('.server-name').click()
  await page.getByText('断开连接', { exact: true }).click()
  await expect(page.locator('.server-row')).toContainText('未连接')
  await page.locator('.server-name').click()
  await expect(page.locator('.remote-group h3')).toHaveText([
    'SSH 连接',
    'Agent 列表',
    '运行环境',
    '数据与存储',
  ])
  await expect(page.getByRole('switch', { name: '自动连接' })).toBeVisible()
  expect(await page.evaluate(() => (window as any).inspections.sort())).toEqual([
    'available_agents',
    'diagnose',
    'environment_setup',
  ])
  await page.locator('.remote-detail').getByText('重新连接', { exact: true }).click()
  await expect(page.locator('.test-result .passed')).toHaveCount(1)
  expect(await page.evaluate(() => (window as any).inspections.length)).toBe(3)
})

test('one personal prompt is editable offline, preserves a draft on cancel and stays independent of servers', async ({
  page,
}) => {
  await page.locator('.profile-nav>button').first().click()
  await page.getByLabel('编辑个人提示词').click()
  await expect(page.locator('.instructions .primary')).toHaveCount(0)
  await page
    .locator('.personal textarea')
    .fill('默认使用中文回复。\n修改项目后运行测试，并简要说明结果。')
  await page.locator('.instructions .primary').click()
  await leaveSettings(page)
  await account(page, true)
  await account(page, false)
  await page.locator('.profile-nav>button').first().click()
  await expect(page.locator('.personal-preview')).toContainText('默认使用中文回复')
  await expect(page.locator('.account-group,.device-line')).toHaveCount(0)
  await page.mouse.move(1, 1)
  if (await page.locator('.toast').isVisible()) await page.getByLabel('关闭提示').click()
  await shot(page, 'personal')
  await page.locator('.personal-preview').click()
  await page.locator('textarea').fill('取消的更改')
  await page.locator('.instructions .secondary').click()
  await expect(page.locator('.personal-preview')).not.toContainText('取消的更改')
  await expect(page.getByLabel('账号菜单')).toHaveCount(0)
  await page.getByText('键盘快捷键').click()
  await page.getByLabel('返回个人设置').click()
  await expect(page.getByText('退出 PaneTide', { exact: true })).toHaveCount(0)
  const app = page.locator('.app-uninstall')
  await app.getByText('卸载', { exact: true }).click()
  const choice = app.getByRole('checkbox')
  await expect(choice).not.toBeChecked()
  await choice.check()
  await app.getByText('取消', { exact: true }).click()
  expect(await page.evaluate(() => (window as any).uninstallRequest)).toBeUndefined()
  await app.getByText('卸载', { exact: true }).click()
  await expect(choice).not.toBeChecked()
  await app.scrollIntoViewIfNeeded()
  await shot(page, 'uninstall')
  await app.getByText('确认卸载').click()
  await expect.poll(() => page.evaluate(() => (window as any).uninstallRequest?.purge)).toBe(false)
  await expect(app.getByRole('alert')).toContainText('测试未执行')
  await choice.check()
  await app.getByText('确认卸载').click()
  await expect.poll(() => page.evaluate(() => (window as any).uninstallRequest?.purge)).toBe(true)
  await app.getByText('取消', { exact: true }).click()
  await page.evaluate(() => {
    ;(window as any).keepLocal = true
  })
  await app.getByText('卸载', { exact: true }).click()
  await expect(app).toContainText('其他 PaneTide 账号')
  await expect(choice).toHaveCount(0)
  await app.getByText('确认卸载').click()
  await expect.poll(() => page.evaluate(() => (window as any).uninstallRequest?.purge)).toBe(false)
})

test('sidebar keeps colors and logo scale on hover and resize', async ({ page }) => {
  await account(page, true)
  await page.keyboard.press('Escape')
  await page.mouse.move(780, 360)
  for (const selector of [
    '.brand-home',
    '.nav-actions:not(.tools)>button',
    '.nav-line.project',
    '.nav-line.chat',
  ]) {
    const row = page.locator(selector).first()
    const style = () =>
      row.evaluate((el) => {
        const s = getComputedStyle(el)
        return [s.color, s.backgroundColor, s.boxShadow]
      })
    const original = await style()
    await row.hover()
    await page.waitForTimeout(200)
    expect(await style()).toEqual(original)
  }
  const logo = page.locator('.wordmark')
  const measure = () => logo.evaluate((el) => el.getBoundingClientRect().width)
  const width = await measure()
  for (const size of [210, 230, 280]) {
    await page
      .locator('.app')
      .evaluate((el, n) => (el as HTMLElement).style.setProperty('--rail', n + 'px'), size)
    await expect.poll(measure).toBe(width)
  }
})

test('installed terminal is available automatically on both connected servers', async ({ page }) => {
  await page.evaluate(() => {
    const w = window as any
    const api = w.__TAURI_INTERNALS__
    const invoke = api.invoke
    w.usageReads = 0
    api.invoke = async (cmd: string, ...args: any[]) => {
      if (cmd === 'usage') w.usageReads++
      const result = await invoke(cmd, ...args)
      return cmd === 'plugin_state' ? { ...result, link: true, online: true } : result
    }
  })
  await account(page, true)
  await account(page, false)
  await page.locator('.profile-nav>button').first().click()
  await expect(page.locator('.personal')).toHaveCount(1)
  await page.getByText('插件管理', { exact: true }).click()
  await expect(page.locator('.link-indicator')).toHaveCount(0)
  await page.getByLabel('安装终端控制').click()
  await page.getByRole('button', { name: '设备管理', exact: true }).click()
  for (const i of [0, 1]) {
    await page.locator('.server-name').nth(i).click()
    await expect(page.getByLabel('允许访问个人设备')).toHaveCount(0)
    await expect(page.getByText('本机终端控制', { exact: true })).toHaveCount(0)
    await expect(page.getByText('测试回连')).toHaveCount(0)
    await page.getByLabel('返回服务器列表').click()
  }
  await page.getByText('插件管理').click()
  await expect(page.locator('[data-plugin=terminal]')).toHaveAttribute('data-installed', 'true')
  expect(await page.evaluate(() => (window as any).usageReads)).toBe(0)
  await page.getByLabel('终端控制详情').click()
  const selector = page.getByLabel('测试服务器')
  const verify = page.getByRole('button', { name: '测试回连', exact: true })
  await expect(selector).toBeVisible()
  await verify.click()
  await expect(page.getByText('回连已验证')).toBeVisible()
  await selector.click()
  await page.locator('[role=menuitemradio][aria-checked=false]').click()
  await expect(verify).toBeVisible()
  await verify.click()
  await expect(page.getByText('回连已验证')).toBeVisible()
  const records = await page.evaluate(() => (window as any).verifiedRoutes)
  expect(records).toHaveLength(2)
  expect(new Set(records.map((r: any) => r.slot)).size).toBe(2)
  for (const row of records) expect(row.route).toBe(row.slot || 'qa-route')
})

test('failed checks keep retry in expanded diagnostics and no device row sets a default', async ({
  page,
}) => {
  await account(page, true)
  await page.evaluate(() => {
    const w = window as any
    w.agents = [
      { kind: 'codex', path: '/usr/bin/codex', name: 'Codex', version: '0.180.0', problem: '' },
    ]
    w.diagnosis = { codex: true, directory: true, login: false, tmux: true, sandbox: 'ok' }
  })
  await page.getByText('设备管理', { exact: true }).click()
  await page.locator('.server-name').click()
  await expect(page.locator('.test-result .danger')).toContainText('登录')
  await expect(page.locator('.agent-line')).toHaveCount(1)
  await expect(page.locator('.agent-check')).toHaveCount(0)
  await page.evaluate(() => {
    ;(window as any).diagnosis = undefined
  })
  const header = page.getByRole('button', { name: '环境状态', exact: true })
  await header.click()
  await expect(page.locator('.runtime-more')).toContainText('登录')
  await page.getByLabel('重新检测', { exact: true }).click()
  await expect(header).toHaveAttribute('aria-expanded', 'true')
  await expect(page.locator('.runtime-more')).not.toContainText('登录')
  await expect(page.locator('.test-result .passed')).toHaveCount(1)
  await expect(page.getByLabel('重新检测运行环境')).toHaveCount(0)
})

test('local agent is available without SSH and uses the native structured backend', async ({ page }) => {
  await page.locator('.station-row').first().click()
  await page.getByText('添加 Agent', { exact: true }).click()
  await page.getByRole('button', { name: '添加 Codex', exact: true }).click()
  await page.getByRole('button', { name: '关联已有应用 Codex', exact: true }).click()
  await page.getByRole('button', { name: '选择', exact: true }).click()
  await page
    .locator('.program-results')
    .getByText(/ChatGPT.app/)
    .click()
  await expect(page.locator('.agent-line')).toContainText('Codex')
  await expect(page.getByLabel('允许其他个人设备使用本机 Agent', { exact: true })).not.toBeChecked()
  await page.locator('.agent-line').click()
  const toggle = page.getByRole('switch', { name: '同步原生项目和对话' })
  await expect(toggle).not.toBeChecked()
  await toggle.click()
  await expect(toggle).toBeChecked()
  await shot(page, 'sync')
  await toggle.click()
  await expect(toggle).not.toBeChecked()
  await page.locator('.agent-line').click()
  await shot(page, 'machine')
  await page.getByLabel('返回设备管理').click()
  await expect(page.locator('.station-row')).not.toContainText('Codex')
  await page.getByLabel('选择 Agent 新建对话').click()
  await page.getByRole('menuitem', { name: 'Codex' }).click()
  await startChat(page)
  await expect(page.locator('.thread-main textarea')).toBeVisible()
  await expect(page.locator('.temporary,.login-page')).toHaveCount(0)
  expect(await page.evaluate(() => (window as any).stationUse.program)).toBe('codex')
  await page.evaluate(() => {
    ;(window as any).desktopBusy = true
  })
  await expect(page.getByText('Codex Desktop 正在使用此对话')).toBeVisible()
  await shot(page, 'desktop-lock')
  await page.evaluate(() => {
    ;(window as any).desktopBusy = false
  })
  await expect(page.getByText('Codex Desktop 正在使用此对话')).toHaveCount(0)
  const row = page.locator('[data-chat]').first()
  const id = await row.getAttribute('data-chat')
  await expect(row).toBeVisible()
  await page.reload()
  await expect(page.locator('.thread-main textarea')).toBeVisible()
  await expect(page.locator('[data-chat]')).toHaveCount(1)
  await expect(page.locator('[data-chat]')).toHaveAttribute('data-chat', id!)
})

test('pair code renews only while idle, rejects itself and closes with settings', async ({ page }) => {
  await page.getByText('关联设备', { exact: true }).click()
  const input = page.getByLabel('配对码', { exact: true })
  await input.fill('3124 k7mt-9qdp')
  await page.locator('.pair-panel .primary').click()
  await expect(page.getByRole('alert')).toContainText('另一台')
  await input.fill('3124 nrzt f74m')
  await page.evaluate(() => {
    const w = window as any
    Object.assign(w.pairing, { expires: Date.now() - 1000, checking: true })
    w.emitPane('station-change', {})
  })
  await expect(page.getByText('正在验证设备')).toBeVisible()
  await page.evaluate(() => {
    const w = window as any
    w.pairing.checking = false
    w.emitPane('station-change', {})
  })
  await expect(page.getByLabel('复制配对码')).toContainText('6821')
  await expect(input).toHaveValue('3124 NRZT F74M')
  await page.getByText('外观设置', { exact: true }).first().click()
  await expect.poll(() => page.evaluate(() => (window as any).pairing)).toBeNull()
})
test('pair from a short code automatically and remove a device', async ({ page }) => {
  await expect(page.locator('.settings-title h1')).toHaveText('设备管理')
  await page.getByText('关联设备', { exact: true }).click()
  await expect(page.getByText('生成配对码')).toHaveCount(0)
  await expect(page.getByLabel('复制配对码')).toContainText('3124')
  await shot(page, 'offer')
  await page.getByText('取消关联', { exact: true }).click()
  await page.getByText('关联设备', { exact: true }).click()
  await page.getByLabel('配对码', { exact: true }).fill('oops')
  await page.locator('.pair-panel .primary').click()
  await expect(page.getByRole('alert')).toContainText('完整')
  await page.getByLabel('配对码', { exact: true }).fill('3124-NRZT-F74M')
  await page.locator('.pair-panel .primary').click()
  await expect(page.getByText('正在关联 Mac mini')).toBeVisible()
  await expect(page.getByText('确认关联')).toHaveCount(0)
  await shot(page, 'pairing')
  await expect(page.locator('.station-row')).toHaveCount(2)
  await shot(page, 'devices')
  await page.locator('.station-row').last().click()
  await expect(page.getByText('Claude Code', { exact: true })).toBeVisible()
  await expect(page.locator('.machine-detail .program-edit')).toHaveCount(0)
  await expect(page.getByRole('switch', { name: '跨网直连', exact: true })).toHaveCount(0)
  await shot(page, 'other')
  await page.getByText('解除关联', { exact: true }).click()
  await page.getByText('确认解除').click()
  await expect(page.locator('.station-row')).toHaveCount(1)
})
test('device network settings keep direct links independent of optional relays', async ({ page }) => {
  await expect(page.getByRole('switch', { name: '跨网直连', exact: true })).toBeChecked()
  await expect(page.getByText('网络使用范围')).toHaveCount(0)
  const expand = page.locator('.network-expand')
  await expand.hover()
  await page.mouse.down()
  const panel = page.locator('.network-connections')
  await expect(panel).toHaveCSS('background-color', 'rgba(0, 0, 0, 0)')
  await page.mouse.up()
  await expect(panel).toHaveCSS('background-color', 'rgba(0, 0, 0, 0)')
  await expect(expand).toHaveAttribute('aria-expanded', 'true')
  await expect(page.locator('.network-paths')).toBeVisible()
  await shot(page, 'network-expanded')
  await expand.click()
  await expect(page.locator('.network-paths')).toHaveCount(0)
  await shot(page, 'network')
  const mode = page.getByLabel('中继服务', { exact: true })
  await expect(mode).toHaveText('关闭')
  const choose = async (name: string) => {
    await mode.click()
    await page.getByRole('menuitemradio', { name, exact: true }).click()
  }
  await choose('免费公共中继')
  await expect(mode).toHaveText('免费公共中继')
  await shot(page, 'public')
  await choose('关闭')
  await expand.click()
  await page.getByText('重新检测', { exact: true }).click()
  await expect(page.getByText(/设备响应/)).toBeVisible()
  await choose('自定义中继')
  const input = page.getByLabel('中继地址', { exact: true })
  await input.fill('http://example.org')
  await page.getByText('保存', { exact: true }).click()
  await expect(page.getByRole('alert')).toContainText('HTTPS')
  await input.fill('https://relay.example.org')
  await page.getByText('保存', { exact: true }).click()
  const toggle = page.getByRole('switch', { name: '跨网直连', exact: true })
  await expect(page.getByLabel('编辑中继地址')).toHaveText('relay.example.org')
  await toggle.click()
  await expect(mode).toBeDisabled()
  await toggle.click()
  await expect(page.getByLabel('编辑中继地址')).toHaveText('relay.example.org')
  await page.getByText('插件管理', { exact: true }).click()
  await expect(page.locator('.plugin-entry')).toHaveCount(3)
  await expect(page.getByText('网络增强')).toHaveCount(0)
})

test.describe('Agent paths at Retina scale', () => {
  test.use({ deviceScaleFactor: 2, viewport: { width: 1100, height: 790 } })
  test('agent editor stays aligned through editing, invalid path and dismissal', async ({ page }) => {
    await account(page, true)
    await page.getByText('设备管理', { exact: true }).click()
    await page.locator('.server-name').click()
    const agents = page
      .locator('.remote-group')
      .filter({ has: page.getByRole('heading', { name: 'Agent 列表' }) })
    const save = async (name: string) => {
      if (process.env.PANETIDE_TEST_SHOTS && test.info().project.name === 'mac-webkit') {
        await page.mouse.move(20, 40)
        await page.waitForTimeout(300)
        await agents.screenshot({ path: process.env.PANETIDE_TEST_SHOTS + '/agents-' + name + '.png' })
      }
    }
    await expect(agents.locator('.agent-line')).toHaveCount(1)
    await expect(agents.locator('.agent-check')).toHaveCount(0)
    await expect(agents.getByLabel('重新检测运行环境')).toHaveCount(0)
    // Let the settings page finish its own entrance before checking row motion.
    await agents.evaluate(async (el) => {
      await Promise.allSettled(
        el
          .closest('.pref')!
          .getAnimations()
          .map((a) => a.finished),
      )
    })
    await save('list')
    await agents.locator('.agent-line').first().click()
    await expect(agents.getByRole('textbox', { name: '程序路径' })).toHaveCount(0)
    await expect(agents.getByRole('button', { name: '复制程序路径', exact: true })).toBeVisible()
    await save('detail')
    await agents.locator('.agent-line').first().click()
    await agents.getByText('添加 Agent', { exact: true }).click()
    const choices = page.locator('.catalog-row')
    await expect(choices).toHaveCount(6)
    for (const width of [1100, 790]) {
      await page.setViewportSize({ width, height: 760 })
      await expect
        .poll(() => choices.evaluateAll((els) => els.every((e) => e.scrollWidth <= e.clientWidth + 1)))
        .toBe(true)
      const ys = await choices
        .first()
        .evaluate((e) =>
          Array.from(e.children).map(
            (el) => el.getBoundingClientRect().top + el.getBoundingClientRect().height / 2,
          ),
        )
      expect(Math.max(...ys) - Math.min(...ys)).toBeLessThan(1.5)
    }
    await page.getByLabel('返回设备详情').click()
    await expect(agents.locator('.agent-line').first()).toHaveAttribute('data-hint', /\/usr\/bin\/codex/)
    await page.getByText('外观设置', { exact: true }).click()
    await page.getByText('浅色', { exact: true }).click()
    await page.getByText('设备管理', { exact: true }).click()
    await page.locator('.server-name').click()
    await save('light')
  })
})

test('a paired structured chat keeps an image draft after a failed transfer, retries only on Send', async ({
  page,
}) => {
  await page.getByText('关联设备', { exact: true }).click()
  await page.getByLabel('配对码', { exact: true }).fill('3124-NRZT-F74M')
  await page.locator('.pair-panel .primary').click()
  await expect(page.locator('.station-row')).toHaveCount(2)
  await page.evaluate(() => {
    const w = window as any
    w.stations[0].agents = [
      { kind: 'codex', name: 'Codex', version: '0.180.0', problem: '', path: '', key: 'remote' },
    ]
    w.emitPane('station-change', {})
    w.uploadFailure = '设备连接已断开'
  })
  await page.locator('.station-row').last().click()
  await page.getByLabel('选择 Agent 新建对话').click()
  await page.locator('.agent-options [role=group]').getByText('Codex', { exact: true }).click()
  const main = page.locator('.thread-main')
  const text = main.locator('textarea')
  await text.fill('在配对设备上查看')
  await main.locator('input[type=file]').setInputFiles({
    name: 'read.png',
    mimeType: 'image/png',
    buffer: readFileSync('src-tauri/icons/icon.png'),
  })
  await main.locator('.thread-send').click()
  await expect(main).toContainText('设备连接已断开')
  await expect(text).toHaveValue('在配对设备上查看')
  await expect(main.locator('.pt-letter')).toHaveCount(0)
  await expect
    .poll(() =>
      main.locator('.thread-files img').evaluate((el) => (el as HTMLImageElement).naturalWidth),
    )
    .toBeGreaterThan(1)
  await shot(page, 'upload-recovered')
  await main.locator('.thread-files img').click()
  await expect(page.locator('.image-viewer')).toContainText('read.png')
  await page.keyboard.press('Escape')
  await page.evaluate(() => {
    const w = window as any
    delete w.uploadFailure
    w.emitPane('station-change', {})
  })
  await expect(main.locator('.thread-files img')).toBeVisible()
  expect(await page.evaluate(() => (window as any).attachments.length)).toBe(0)
  await main.locator('.thread-send').click()
  await expect(main.locator('.thread-files')).toHaveCount(0)
  await expect(text).toHaveValue('')
  await expect
    .poll(() =>
      page.evaluate(
        () => (window as any).stats.writes.filter((s: string) => s.includes('"op":"send"')).length,
      ),
    )
    .toBe(1)
  const summary = await page.evaluate(() => {
    const w = window as any
    return {
      target: w.stationUse,
      files: w.attachments,
      messages: w.stats.writes.filter((s: string) => s.includes('"op":"send"')),
    }
  })
  expect(summary.target).toMatchObject({ device: 'other', program: 'remote' })
  expect(summary.files).toHaveLength(1)
  expect(summary.files[0]['x-panetide-server']).toBe(summary.target.id)
  expect(summary.messages).toHaveLength(1)
  expect(JSON.parse(summary.messages[0]).files[0].path).toMatch(/read\.png$/)
})

test('a paired Claude ACP chat retains its input through a link outage and never resubmits the message', async ({
  page,
}) => {
  await expect(page.locator('.settings-title h1')).toHaveText('设备管理')
  await page.getByText('关联设备', { exact: true }).click()
  await page.getByLabel('配对码', { exact: true }).fill('3124-NRZT-F74M')
  await page.locator('.pair-panel .primary').click()
  await expect(page.locator('.station-row')).toHaveCount(2)
  await page.locator('.station-row').last().click()
  await page.getByLabel('选择 Agent 新建对话').click()
  await page.locator('.agent-options [role=group]').getByText('Claude Code', { exact: true }).click()
  await page.evaluate(() => {
    const w = window as any
    w.liveFields = [
      {
        field: 'mode',
        key: 'mode',
        value: 'default',
        choices: [
          { value: 'default', label: 'Default' },
          { value: 'plan', label: 'Plan' },
        ],
      },
    ]
  })
  await startChat(page)
  const input = page.locator('.thread-main textarea').last()
  await expect(input).toBeEditable()
  const original = await input.elementHandle()
  await expect(page.locator('.xterm-rows')).toHaveCount(0)
  await expect(page.locator('.mode-button')).toHaveText('Default')
  await input.fill('未发出的草稿')
  const change = async (online: boolean) =>
    page.evaluate((v) => {
      const w = window as any
      w.stations[0].online = v
      w.emitPane('station-change', {})
    }, online)
  await change(false)
  await page.evaluate(() => {
    const w = window as any
    w.emitPane('panetide-transport', { channels: [w.lastChatChannel], attempt: 1 })
  })
  await expect(input).toHaveValue('未发出的草稿')
  await expect(page.locator('.thread-main .pt-notice')).toHaveCount(0)
  await change(true)
  await page.evaluate(() => {
    const w = window as any
    w.emitPane('panetide-transport', { channels: [w.lastChatChannel], attempt: 0 })
  })
  await expect(input).toHaveValue('未发出的草稿')
  expect(await original!.evaluate((node) => node.isConnected)).toBeTruthy()
  const stats = await page.evaluate(() => (window as any).stats)
  expect(stats.attach).toBe(1)
  expect(stats.writes.filter((v: string) => v.includes('"op":"send"'))).toHaveLength(1)
  expect(stats.writes.join('')).not.toContain('未发出的草稿')
})

test('cross-server execution shows the target and literal command, Escape refuses', async ({ page }) => {
  await account(page, true)
  await page.locator('[data-chat=chat0]').first().click()
  await expect(page.locator('.termhost')).toBeVisible()
  const command = "git status --short && printf '%s' '一行命令'"
  await page.evaluate((text) => {
    ;(window as any).emitPane('panetide-approval', {
      id: 'cross',
      route: 'qa-route',
      expires: Date.now() + 75000,
      call: { tool: 'server_ssh', chatId: 'chat0', args: { server: 'build', command: text } },
      target: 'build · alice@build.example:22',
    })
  }, command)
  await expect(page.locator('.approval,.tool-activity')).toHaveCount(0)
})

test('new chat groups agents under named hosts and routes identical labels by slot', async ({
  page,
}) => {
  await account(page, true)
  await page.getByLabel('选择 Agent 新建对话').click()
  await expect(page.locator('.agent-options [role=group]')).toHaveCount(1)
  await expect(page.locator('.agent-options [role=separator]')).toHaveCount(0)
  await expect(page.locator('.agent-options [role=menuitemcheckbox]')).toHaveCount(0)
  await page.keyboard.press('Escape')
  await account(page, false)
  await page.getByRole('button', { name: '设备管理', exact: true }).click()
  await page.locator('.server-name').first().click()
  await page.getByLabel('重命名服务器').click()
  await page.getByLabel('服务器名称').fill('192.0.2.26')
  await page.getByLabel('服务器名称').press('Enter')
  await page.getByLabel('返回服务器列表').click()
  await page.locator('.station-row').first().click()
  await page.getByText('添加 Agent', { exact: true }).click()
  await page.getByRole('button', { name: '添加 Codex', exact: true }).click()
  await page.getByRole('button', { name: '关联已有应用 Codex', exact: true }).click()
  await page.getByRole('button', { name: '选择', exact: true }).click()
  await page
    .locator('.program-results')
    .getByText(/ChatGPT.app/)
    .click()
  await expect(page.locator('.agent-line')).toContainText('Codex')
  await page.getByLabel('返回设备管理').click()
  await leaveSettings(page)
  await page.getByLabel('选择 Agent 新建对话').click()
  const menu = page.locator('.agent-options')
  await expect(menu.locator('[role=group] > div:first-child')).toHaveText(['本机', '192.0.2.26', 'work'])
  await expect(menu.getByRole('separator')).toHaveCount(2)
  await expect(menu.getByRole('menuitemcheckbox')).toHaveCount(3)
  await expect(menu.locator('[role=group] [role=menuitem]')).toHaveText(['Codex', 'Codex', 'Codex'])
  if (process.env.PANETIDE_TEST_SHOTS && test.info().project.name === 'mac-webkit') {
    await menu.screenshot({
      path: process.env.PANETIDE_TEST_SHOTS + '/agent-menu.png',
      animations: 'disabled',
    })
  }
  await menu.getByRole('group', { name: 'work' }).getByRole('menuitem').click()
  await startChat(page)
  await expect(page.locator('.pane.active')).toHaveAttribute('data-id', /_/)
  await page.getByLabel('选择 Agent 新建对话').click()
  await menu.getByRole('group', { name: '192.0.2.26' }).getByRole('menuitem').click()
  await startChat(page)
  await expect(page.locator('.pane.active')).toHaveAttribute('data-id', /^[0-9a-f-]{36}$/)
})

test('private mode and relay choices stay independent across setting pages', async ({ page }) => {
  await account(page, true)
  await page.getByText('设备管理', { exact: true }).click()
  await page.locator('.server-name').click()
  const via = page.getByRole('switch', { name: '允许通过此服务器中转' })
  await expect(via).toBeChecked()
  await via.click()
  await expect(via).not.toBeChecked()
  await page.getByLabel('返回服务器列表').click()
  await page.locator('.station-row').first().click()
  const share = page.getByRole('switch', { name: '允许本机作为中转' })
  await expect(share).not.toBeChecked()
  await share.click()
  await expect(share).toBeChecked()
  await expect(page.getByRole('switch', { name: '允许其他个人设备使用本机 Agent' })).not.toBeChecked()
  await page.getByLabel('返回设备管理').click()
  const choice = page.getByRole('switch', { name: '跨网直连', exact: true })
  await choice.click()
  await expect(choice).not.toBeChecked()
  await expect(page.getByLabel('中继服务', { exact: true })).toBeDisabled()
  await page.locator('.network-expand').click()
  await shot(page, 'restricted')
})
test('desktop bundle selection, native project visibility, disable and remove', async ({ page }) => {
  await page.evaluate(() => {
    ;(window as any).historyFixture = true
  })
  await page.locator('.station-row').first().click()
  await page.getByText('添加 Agent', { exact: true }).click()
  await page.getByRole('button', { name: '添加 Codex', exact: true }).click()
  await page.getByRole('button', { name: '关联已有应用 Codex', exact: true }).click()
  await page.getByRole('button', { name: '选择', exact: true }).click()
  await expect(page.locator('.program-results')).toBeVisible()
  await shot(page, 'app-choices')
  await page
    .locator('.program-results')
    .getByText(/ChatGPT.app/)
    .click()
  await page.locator('.agent-line').first().click()
  const sw = page.getByRole('switch', { name: '同步原生项目和对话' })
  await sw.click()
  await expect(page.locator('.project').filter({ hasText: 'Desktop 项目' })).toHaveCount(1)
  await expect(page.locator('[data-chat]').filter({ hasText: '桌面原生对话' }).first()).toBeAttached()
  await shot(page, 'import')
  await sw.click()
  await expect(page.locator('.project').filter({ hasText: 'Desktop 项目' })).toHaveCount(0)
  await expect(page.locator('[data-chat]').filter({ hasText: '桌面原生对话' })).toHaveCount(0)
  await page.locator('.program-remove').click()
  await page.getByText('确认移除', { exact: true }).click()
  await expect(page.locator('.agent-line')).toHaveCount(0)
})
test('bidirectional Codex project edits, detachment and deletion retain the thread', async ({
  page,
}) => {
  await page.evaluate(() => {
    ;(window as any).historyFixture = true
  })
  await page.locator('.station-row').first().click()
  await page.getByText('添加 Agent', { exact: true }).click()
  await page.getByRole('button', { name: '添加 Codex', exact: true }).click()
  await page.getByRole('button', { name: '关联已有应用 Codex', exact: true }).click()
  await page.getByRole('button', { name: '选择', exact: true }).click()
  await page
    .locator('.program-results')
    .getByText(/ChatGPT.app/)
    .click()
  await page.locator('.agent-line').first().click()
  await page.getByRole('switch', { name: '同步原生项目和对话' }).click()
  const row = page.locator('.project').filter({ hasText: 'Desktop 项目' })
  await expect(row).toBeVisible()
  await row.click({ button: 'right' })
  await page.getByRole('menuitem', { name: '重命名项目' }).click()
  await expect(page.locator('.dialog .folder-button')).toHaveCount(0)
  await page.locator('.dialog input').first().fill('PaneTide 修改')
  await page.locator('.dialog [type=submit]').click()
  await expect(page.locator('.project')).toContainText('PaneTide 修改')
  await page.evaluate(() => {
    ;(window as any).projectsFixture[0].name = 'Desktop 修改'
  })
  await page.getByLabel('同步历史').click()
  await expect(page.locator('.project')).toContainText('Desktop 修改')
  const chat = page.locator('[data-chat]').filter({ hasText: '桌面原生对话' }).last()
  await chat.click({ button: 'right' })
  await expect(page.getByRole('menuitem', { name: '移到项目' })).toHaveCount(0)
  await page.getByRole('menuitem', { name: '移出项目' }).click()
  await expect.poll(() => page.evaluate(() => (window as any).fixtureDest)).toBe('')
  await chat.click({ button: 'right' })
  await page.getByRole('menuitem', { name: '重命名' }).click()
  await page.locator('.dialog input').first().fill('已改名的对话')
  await page.locator('.dialog [type=submit]').click()
  await expect(page.locator('[data-chat]').last()).toContainText('已改名的对话')
  await page.locator('.project').click({ button: 'right' })
  await page.getByRole('menuitem', { name: '移除项目' }).click()
  await expect(page.locator('.dialog')).toContainText('Codex')
  await expect(page.getByRole('checkbox')).not.toBeChecked()
  await shot(page, 'sync-delete')
  await page.getByRole('checkbox').check()
  await shot(page, 'sync-delete-checked')
  await page.locator('.dialog [type=submit]').click()
  await expect(page.locator('.project')).toHaveCount(0)
  await expect(page.locator('[data-chat]').last()).toContainText('已改名的对话')
  const remove = async () => {
    await page.locator('[data-chat]').last().click({ button: 'right' })
    await page.getByRole('menuitem', { name: '删除', exact: true }).click()
  }
  await remove()
  await expect(page.locator('.dialog.delete')).toHaveCount(0)
  await expect
    .poll(() => page.evaluate(() => (window as any).personalDelete))
    .toMatchObject({ native: true, op: 'remove' })
})

test('a synchronized SSH server owns its programs, projects and search results when reached through a peer', async ({
  page,
}) => {
  await page.evaluate(() => {
    const w = window as any
    const id = '11111111-1000-4000-8000-000000000008'
    const project = '11111111-1000-4000-8000-000000000002'
    w.serverDirectory = [
      {
        host: 'build.example',
        user: 'devssh',
        port: 2222,
        alias: '构建机',
        directory: '/work/dev',
        account: 'dev',
        programs: { [id]: 'codex' },
      },
    ]
    w.sharedDetails = {
      system: { name: 'Ubuntu 24.04 LTS', arch: 'x86_64' },
      programs: { [id]: { kind: 'codex', path: '/opt/tools/codex', version: '0.180.0' } },
      directory: '/work/dev',
      runtime: { checked: true, location: '/home/dev/.panetide/environment', programs: {} },
      usage: { bytes: 4194304, cache: 2048, path: '/home/dev/.panetide' },
      latency: 27,
    }
    w.remoteProjectRows = [{ id: project, name: '测试仓库', path: '/work/dev/sample' }]
    w.stations = [
      {
        id: 'peer',
        name: 'Mac mini',
        path: 'P2P 直连',
        transport: 'WebRTC',
        latency: 18,
        platform: 'macos',
        cpu: 'arm64',
        personal: true,
        online: true,
        capabilities: [],
        agents: [
          {
            key: 'ssh:' + id,
            kind: 'codex',
            name: 'Codex · build.example',
            version: '',
            problem: '',
            path: '',
          },
        ],
      },
    ]
    const h = {
      id: '11111111-1000-4000-8000-000000000005',
      name: '测试对话',
      projectId: project,
      cwd: '/work/dev/sample',
      structured: true,
      created: Date.now(),
      updated: Date.now(),
    }
    localStorage.setItem('station.test.peerssh:' + id, JSON.stringify({ [h.id]: h }))
    w.emitPane('station-change', {})
  })
  await expect(page.locator('.server-row')).toContainText('devssh@build.example:2222')
  await expect(page.locator('.server-row')).toContainText('已连接')
  await expect(page.locator('.station-row:not(.server-row)').last()).not.toContainText('Codex')
  await page.locator('.server-row').click()
  await expect(page.locator('.agent-entry')).toContainText('Codex')
  await expect(page.locator('.remote-detail')).toContainText('/work/dev')
  await expect(page.locator('.remote-detail')).toContainText('Ubuntu 24.04 LTS · x86_64')
  await expect(page.locator('.remote-detail')).toContainText('/home/dev/.panetide/environment')
  await expect(page.locator('.agent-entry')).toContainText('0.180.0')
  await page.locator('.agent-line').first().click()
  await expect(page.locator('.program-path')).toContainText('/opt/tools/codex')
  await page.locator('.storage').scrollIntoViewIfNeeded()
  await expect(page.locator('.storage')).toContainText('4 MB')
  await expect(page.locator('.storage button')).toHaveCount(0)
  await expect(page.getByText('断开连接', { exact: true })).toHaveCount(0)
  await shot(page, 'sync-server')
  await page.getByLabel('返回服务器列表').click()
  await page.locator('.network-expand').click()
  await expect(page.locator('.network-paths')).toContainText('经 Mac mini 中转')
  await expect(page.locator('.server-time')).toContainText(/\d+ ms/)
  const measured = await page.locator('.server-time').innerText()
  expect(parseInt(measured.match(/(\d+) ms/)![1], 10)).toBeGreaterThan(27)
  const server = page.locator('.server-path .fold-trigger')
  const peer = page.locator('.network-paths > .connection-line').first()
  await expect(peer).toBeVisible()
  const style = (el: Element) => [
    getComputedStyle(el).fontSize,
    getComputedStyle(el).lineHeight,
    el.getBoundingClientRect().height,
    el.getBoundingClientRect().right,
  ]
  expect(await server.evaluate(style)).toEqual(await peer.evaluate(style))
  await server.click()
  await expect(server).toHaveCSS('background-color', 'rgba(0, 0, 0, 0)')
  const path = page.getByRole('list', { name: '连接路径' })
  await expect(path.locator('li')).toHaveCount(3)
  await expect(path.locator('li').first()).toHaveText('MacBook Pro')
  await expect(path.locator('li').nth(1)).toContainText('Mac mini')
  await expect(path.locator('li').last()).toContainText('构建机')
  await expect(path.locator('small')).toHaveText([/WebRTC · P2P 直连\s*18 ms/, /SSH\s*27 ms/])
  await path.scrollIntoViewIfNeeded()
  expect(
    await page.evaluate(() =>
      (window as any).sharedInspections.filter((k: string) => k === 'serverInfo'),
    ),
  ).toHaveLength(1)
  await shot(page, 'ssh-route')
  await expect(page.locator('.project').filter({ hasText: '测试仓库' })).toHaveCount(1)
  await page.getByLabel('选择 Agent 新建对话').click()
  await expect(page.locator('.agent-options')).not.toContainText('Mac mini')
  await expect(page.locator('.agent-options')).toContainText('Codex · 构建机')
  await page.keyboard.press('Escape')
  await page.getByLabel('搜索聊天', { exact: true }).click()
  await expect(page.locator('.hit-title')).toContainText('测试对话')
  await expect(page.locator('.hit-title small')).toHaveCount(0)
  await expect(page.locator('.search-tabs button')).toHaveText(['全部', '已归档'])
  await expect(page.locator('.search-tabs optgroup[label=服务器] option')).toHaveText('构建机')
  await page.keyboard.press('Escape')
  await page.evaluate(() => {
    const w = window as any
    w.stations[0].online = false
    w.stations[0].agents = []
    w.emitPane('station-change', {})
  })
  await expect(page.locator('.server-row')).toContainText('未连接')
  await page.locator('.server-row').click()
  await expect(page.locator('.agent-entry')).toContainText('Codex')
  await expect(page.locator('.agent-entry')).toContainText('0.180.0')
  await expect(page.locator('.remote-detail')).toContainText('Ubuntu 24.04 LTS · x86_64')
  await expect(page.locator('.remote-detail')).toContainText('devssh')
  await page.getByRole('button', { name: '在本机连接' }).click()
  await expect(page.getByLabel('地址', { exact: true })).toHaveValue('devssh@build.example:2222')
})

test('late SSH registration enriches an already visible route and follows aliases without duplicate rows', async ({
  page,
}) => {
  await page.evaluate(() => {
    const w = window as any
    const id = '11111111-1000-4000-8000-000000000009'
    const project = '11111111-1000-4000-8000-000000000002'
    w.pendingServer = {
      host: 'late.example',
      user: 'shell',
      port: 22,
      alias: '',
      directory: '/work',
      account: 'dev',
      programs: { [id]: 'qoder' },
    }
    w.remoteProjectRows = [{ id: project, name: '同步项目', path: '/work/sample' }]
    w.stations = [
      {
        id: 'peer',
        name: 'Mac mini',
        platform: 'macos',
        cpu: 'arm64',
        personal: true,
        online: true,
        capabilities: [],
        agents: [
          {
            key: 'ssh:' + id,
            kind: 'qoder',
            name: 'Qoder CN · late.example',
            version: '',
            problem: '',
            path: '',
          },
        ],
      },
    ]
    const h = {
      id: '11111111-1000-4000-8000-000000000005',
      name: '测试同步顺序',
      projectId: project,
      cwd: '/work/sample',
      structured: true,
      created: Date.now(),
      updated: Date.now(),
    }
    localStorage.setItem('station.test.peerssh:' + id, JSON.stringify({ [h.id]: h }))
    w.emitPane('station-change', {})
  })
  await expect(page.locator('.chat').filter({ hasText: '测试同步顺序' })).toHaveCount(1)
  await page.evaluate(() => {
    const w = window as any
    w.serverDirectory = [w.pendingServer]
    w.emitPane('station-change', {})
  })
  await expect(page.locator('.server-row small')).toHaveText('shell')
  await expect(page.locator('.project').filter({ hasText: '同步项目' })).toHaveCount(1)
  await page.evaluate(() => {
    const w = window as any
    w.serverDirectory = [{ ...w.pendingServer, alias: '工作站', directory: '/work/new' }]
    w.emitPane('station-change', {})
  })
  await expect(page.locator('.server-row b')).toHaveText('工作站')
  await expect(page.locator('.server-row small')).toHaveText('shell@late.example')
  await page.locator('.server-row').click()
  await expect(page.locator('.remote-detail')).toContainText('/work/new')
  await expect(page.locator('.agent-entry')).toHaveCount(1)
  await expect(page.locator('.project').filter({ hasText: '同步项目' })).toHaveCount(1)
})
