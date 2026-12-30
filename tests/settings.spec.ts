import { test, expect } from '@playwright/test'
import { mockIpc } from './ipc'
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
    await page.locator('.settings-title .back').click()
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
    await expect(page.locator('.agent-picker')).toBeVisible()
    expect(await page.evaluate(() => (window as any).lastInspection)).toMatchObject({
      user: 'test',
      host: 'host',
      port: 2222,
      passwordLogin: true,
      passwordSent: true,
      identity: '',
    })
    await page.getByLabel('取消添加服务器').click()
    await page.getByText('插件管理', { exact: true }).first().click()
    for (const name of ['终端控制', '浏览器控制', '电脑控制', '网络增强']) {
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
    await page.getByText('修改本机密码').click()
    await expect(page.getByPlaceholder('当前密码')).toBeFocused()
    await shot('password')
    await page.getByRole('button', { name: '显示新密码' }).click()
    await expect(page.getByPlaceholder('新密码')).toHaveAttribute('type', 'text')
    await expect(page.getByPlaceholder('当前密码')).toHaveAttribute('type', 'password')
    await page.getByRole('button', { name: '隐藏新密码' }).click()
    await page.getByRole('button', { name: '显示当前密码' }).click()
    await expect(page.getByPlaceholder('新密码')).toHaveAttribute('type', 'password')
    await page.keyboard.press('Escape')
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
  await page.getByRole('button', { name: '进入', exact: true }).click()
  await page.locator('[data-chat=chat0]').first().click()
  await page.locator('[data-chat=chat1]').first().click({ button: 'right' })
  await page.getByRole('menuitem', { name: '在分屏中打开' }).hover()
  // The first SSH frame can arrive while the split submenu is open.
  await expect(page.locator('.xterm-rows').first()).toContainText('OpenAI Codex')
  await page.getByRole('menuitem', { name: '移到右侧' }).click({ timeout: 5000 })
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
