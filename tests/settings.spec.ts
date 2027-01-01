import { dockRight } from './dockRight'
import { test, expect } from '@playwright/test'
import { leaveSettings, mockIpc } from './ipc'
for (const theme of ['星云', '潮汐', '晨雾', '浅色', '深色']) {
  test('settings surfaces ' + theme, async ({ page }) => {
    await mockIpc(page)
    await page.goto('/')
    const shot = async (name: string) => {
      await page.waitForTimeout(340)
      expect(
        await page.locator('.settings').evaluate((el) => el.scrollWidth <= el.clientWidth + 1),
      ).toBeTruthy()
      if (process.env.PANETIDE_TEST_SHOTS && test.info().project.name === 'mac-webkit')
        await page.screenshot({
          path: process.env.PANETIDE_TEST_SHOTS + '/' + theme + '-' + name + '.png',
        })
    }
    await page.getByText('外观设置', { exact: true }).first().click()
    await page.getByText(theme, { exact: true }).click()
    await page.getByText('设备管理', { exact: true }).first().click()
    await page.locator('.station-row').first().click()
    await page.locator('.storage').scrollIntoViewIfNeeded()
    await expect(page.locator('.storage-meter')).toBeVisible()
    await shot('storage')
    await page.getByLabel('清理缓存说明').focus()
    await expect(page.getByRole('tooltip')).toContainText('草稿')
    await shot('storage-tip')
    await expect(page.getByRole('tooltip')).toBeVisible()
    await page.keyboard.press('Escape')
    await expect(page.getByRole('tooltip')).toHaveCount(0)
    await expect(page.locator('.storage .danger')).toHaveCount(0)
    await page.locator('.profile-nav>button').first().click()
    const app = page.locator('.app-uninstall')
    await app.getByText('卸载', { exact: true }).click()
    await expect(app.getByRole('checkbox', { name: /同时移除/ })).not.toBeChecked()
    await app.scrollIntoViewIfNeeded()
    await shot('storage-confirm')
    await app.getByText('取消', { exact: true }).click()
    await page.getByText('设备管理', { exact: true }).first().click()
    await expect(page.locator('.settings-title .back')).toHaveCount(0)
    await leaveSettings(page)
    await page.locator('.welcome-add').click()
    await expect(page.locator('.quick-host')).toHaveCount(2)
    await shot('host')
    await page.setViewportSize({ width: 780, height: 600 })
    await page.getByText('密码登录').click()
    await page.getByLabel('地址', { exact: true }).fill('test@host:2222')
    await page.getByLabel('SSH 密码').fill('example')
    await page.evaluate(() =>
      (window as any).emitPane('ssh-challenge', {
        id: 'mock',
        host: 'test@host:2222',
        prompt: '(test@host) Verification code:',
      }),
    )
    await expect(page.getByRole('dialog')).toBeVisible()
    await expect(page.getByRole('dialog')).not.toContainText('Verification code:')
    await shot('verify')
    await page.getByText('取消', { exact: true }).click()
    await page.getByText('开始连接').click()
    await expect(page.locator('.server-row').first()).toBeVisible()
    expect(await page.evaluate(() => (window as any).lastInspection)).toMatchObject({
      user: 'test',
      host: 'host',
      port: 2222,
      passwordLogin: true,
      passwordSent: true,
      identity: '',
    })
    await page.getByText('插件管理', { exact: true }).first().click()
    await expect(page.locator('.settings-title .back')).toHaveCount(0)
    await expect(page.locator('.plugin-entry')).toHaveCount(3)
    for (const name of ['终端控制', '浏览器控制', '电脑控制']) {
      await page.getByLabel(name + '详情').click()
      await expect(page.locator('.settings-title h1')).toHaveText('插件管理')
      await expect(page.locator('.plugin-preview')).toBeVisible()
      await expect(page.locator('.plugin-preview button:enabled')).toHaveCount(0)
      if (name === '终端控制') await shot('preview')
      await page.locator('.settings-title .back').click()
    }
    await page.locator('.profile-nav button').click()
    await expect(page.locator('.profile-nav')).toContainText('dev')
    await expect(page.locator('.personal')).not.toContainText(/关联服务器|个人设备/)
    await shot('personal')
    await page.setViewportSize({ width: 760, height: 680 })
    await shot('personal-small')
    await page.getByText('切换账号').click()
    await expect(page.locator('.local-account')).toContainText('断开本机连接')
    await page.locator('.local-account').getByText('取消').click()
    await page.getByText('键盘快捷键').click()
    await page.keyboard.press('Escape')
    await expect(page.locator('.personal-preview')).toBeVisible()
  })
}
test('automatic recovery waits for one in-place challenge across panes', async ({ page }) => {
  await mockIpc(page)
  await page.goto('/')
  await page.locator('.welcome-add').click()
  await page.locator('.quick-host').first().click()
  await leaveSettings(page)
  await page.locator('[data-chat=chat0]').first().click()
  await expect(page.locator('.xterm-rows').first()).toContainText('OpenAI Codex')
  await dockRight(page, page.locator('.chat [data-chat=chat1]').first())
  await expect(page.locator('.pane')).toHaveCount(2)
  await page.addInitScript(() => {
    ;(window as any).testChallenge = true
  })
  await page.reload()
  await expect(page.getByText('继续连接')).toHaveCount(2)
  await expect(page.getByRole('dialog')).toHaveCount(0)
  await page.getByText('继续连接').first().click()
  await expect(page.getByRole('dialog')).toHaveCount(1)
  await page.getByLabel('验证码').fill('12345678')
  await page.keyboard.press('Enter')
  await expect(page.locator('.pane .termhost')).toHaveCount(2)
  await expect(page.locator('.settings')).toHaveCount(0)
  expect(await page.evaluate(() => (window as any).authCount)).toBe(1)
})
test('personal history location follows a verified move', async ({ page }) => {
  await mockIpc(page)
  await page.goto('/')
  await expect(page.locator('.welcome-add')).toBeVisible()
  await page.getByText('外观设置', { exact: true }).first().click()
  await page.getByText('设备管理', { exact: true }).first().click()
  await page.locator('.station-row').first().click()
  await page.locator('.storage').scrollIntoViewIfNeeded()
  await expect(page.locator('.history-path')).toContainText('/conversations')
  await page.locator('.history-path').click()
  await expect(page.locator('.folder-picker')).toContainText('选择聊天记录存储位置')
  await page.getByLabel('输入路径').click()
  await page.getByLabel('目录路径').fill('/Users/test/Documents')
  await page.getByLabel('目录路径').press('Enter')
  await expect(page.locator('.folder-path')).toContainText('Documents')
  await page.locator('.folder-picker .primary').click()
  await expect(page.locator('.history-path')).toContainText('/Users/test/Documents/conversations')
  if (process.env.PT_REVIEW)
    await page.screenshot({
      path: process.env.PT_REVIEW + '/moved-' + test.info().project.name + '.png',
    })
})

test('storage aligns paths from Windows even when opened on a Mac', async ({ page }) => {
  await mockIpc(page)
  await page.goto('/')
  await expect(page.locator('.welcome-add')).toBeVisible()
  await page.evaluate(() => {
    const w = window as any
    const original = w.__TAURI_INTERNALS__.invoke
    w.__TAURI_INTERNALS__.invoke = async (cmd: string, args: any, opts: any) => {
      const v = await original(cmd, args, opts)
      const path = 'C:\\Users\\Example\\.panetide/desktop'
      if (cmd === 'usage_local')
        Object.assign(v, {
          path,
          historyPath:
            path +
            '/a-very-long-directory-for-projects-and-archived-data/long-name/another-long-name/conversations',
        })
      if (cmd === 'station_snapshot')
        Object.assign(v, { directory: 'E:\\agent/workspace', runtimeDirectory: path + '/environment' })
      return v
    }
  })
  await page.getByText('外观设置', { exact: true }).first().click()
  await page.getByText('设备管理', { exact: true }).first().click()
  await page.evaluate(() => (window as any).emitPane('station-change', {}))
  await page.locator('.station-row').first().click()
  const card = page.locator('.storage')
  await card.scrollIntoViewIfNeeded()
  await expect(card.locator('.history-path')).toContainText('\\conversations')
  await expect(card).not.toContainText('/desktop')
  await expect(page.locator('.directory-row').filter({ hasText: '默认工作目录' })).toContainText(
    'E:\\agent\\workspace',
  )
  const rows = await card.locator('.storage-location').evaluateAll((rows) =>
    rows.map((row) => {
      const x = row.querySelector('.storage-path')!.getBoundingClientRect()
      const name = row.firstElementChild!.getBoundingClientRect()
      return { left: x.left, inline: Math.abs(name.top + name.bottom - (x.top + x.bottom)) < 4 }
    }),
  )
  expect(rows).toHaveLength(2)
  expect(rows[0].left).toBe(rows[1].left)
  expect(rows.every((r) => r.inline)).toBe(true)
  if (process.env.PT_REVIEW)
    await page.screenshot({
      path: process.env.PT_REVIEW + '/storage-' + test.info().project.name + '.png',
    })
  await page.setViewportSize({ width: 680, height: 730 })
  await expect.poll(() => card.evaluate((el) => el.scrollWidth <= el.clientWidth + 1)).toBe(true)
})
