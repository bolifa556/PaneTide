import { expect, test, type Page } from '@playwright/test'
import manifest from '../package.json' with { type: 'json' }
import { mockIpc } from './ipc'
const profile = (p: Page) => p.locator('.profile-nav>button').first().click()
const shot = async (p: Page, id: string) => {
  if (!process.env.PT_REVIEW) return
  await p.mouse.move(8, 60)
  await p.waitForTimeout(200)
  await p.screenshot({ path: process.env.PT_REVIEW + '/app-update-' + id + '.png' })
}
test.beforeEach(async ({ page }) => {
  await mockIpc(page)
  await page.goto('/')
  await page.locator('.welcome-add').click()
  await page.locator('.quick-host:enabled').first().click()
  await page.getByRole('button', { name: '进入', exact: true }).click()
  await page.evaluate(() => {
    const w = window as any
    w.appRelease = {
      version: '0.39.0',
      published: '2026-12-31T01:05:00Z',
      size: 8200102,
      link: 'https://github.com/bolifa556/PaneTide/releases/tag/v0.39.0',
      body: '## 本次更新\n- 优化主聊天和侧聊的滚动体验\n- 断线后保留工作进度和输入内容\n- 支持在图片上标注位置',
    }
  })
})
test('manual application update keeps progress, cancels and requires approval for active work', async ({
  page,
}) => {
  await profile(page)
  const line = page.locator('.app-version')
  await expect(line).toBeVisible()
  await expect(line).toContainText('版本 ' + manifest.version)
  expect(await page.evaluate(() => (window as any).checksPane)).toBeUndefined()
  await line.getByText('检查更新').click()
  const panel = page.locator('.app-update')
  await expect(panel).toContainText('0.39.0')
  await expect(panel).toContainText('7.8 MB')
  await panel.getByText('下载并更新').click()
  const progress = () =>
    page.evaluate(() =>
      (window as any).emitPane('panetide-update-progress', {
        received: 5610043,
        total: 8200102,
        verifying: false,
      }),
    )
  await progress()
  await expect(panel).toContainText('68%')
  await shot(page, 'progress')
  await panel.getByText('后台下载').click()
  await expect(panel).toHaveCount(0)
  await page.getByRole('button', { name: '设备管理', exact: true }).first().click()
  await profile(page)
  await expect(line).toContainText('68%')
  await line.locator('button').click()
  await panel.getByText('取消下载').click()
  await expect(panel).toContainText('下载并更新')
  await panel.getByText('下载并更新').click()
  await expect.poll(() => page.evaluate(() => (window as any).appDownloads)).toBe(2)
  await page.evaluate(() => {
    const w = window as any
    w.panetideJobs = 2
    w.finishUpdate()
  })
  await expect(panel).toContainText('还有 2 个对话')
  expect(await page.evaluate(() => (window as any).appRestart)).toBeUndefined()
  await shot(page, 'busy')
  await panel.getByText('稍后重启').click()
  await line.getByText('重启并更新').click()
  await panel.getByRole('button', { name: '立即重启', exact: true }).click()
  await expect.poll(() => page.evaluate(() => (window as any).appRestart?.confirmed)).toBe(true)
  expect(await page.evaluate(() => (window as any).checksPane)).toBe(1)
})
test('a background download never initiates restart and a foreground one saves before restart', async ({
  page,
}) => {
  await profile(page)
  const panel = page.locator('.app-update')
  await page.locator('.app-version button').click()
  await panel.getByText('下载并更新').click()
  await panel.getByText('后台下载').click()
  await page.evaluate(() => (window as any).finishUpdate())
  await expect(page.locator('.app-version')).toContainText('重启并更新')
  expect(await page.evaluate(() => (window as any).appRestart)).toBeUndefined()
  await page.locator('.app-version button').click()
  await page.evaluate(() => {
    ;(window as any).appRestartError = '签名不匹配，已保留原版本'
  })
  await panel.getByRole('button', { name: '立即重启', exact: true }).click()
  await expect(panel.getByRole('alert')).toContainText('已保留原版本')
  await shot(page, 'rejected')
  await panel.getByText('重新下载').click()
  await page.evaluate(() => {
    const w = window as any
    w.appRestartError = null
    w.finishUpdate()
  })
  await expect.poll(() => page.evaluate(() => (window as any).appRestart?.confirmed)).toBe(false)
})
test('check failure is inline, newest version feedback and command palette share the same application check', async ({
  page,
}) => {
  await page.evaluate(() => {
    ;(window as any).updateError = '暂时无法连接 GitHub，请检查网络'
  })
  await page.keyboard.press('Meta+k')
  const input = page.locator('.dialog input').first()
  await input.fill('>更新')
  await input.press('Enter')
  const line = page.locator('.app-version')
  await expect(line).toContainText('暂时无法连接 GitHub')
  await line.scrollIntoViewIfNeeded()
  await shot(page, 'offline')
  await page.evaluate(() => {
    const w = window as any
    w.appRelease = null
    w.updateError = undefined
  })
  await line.getByText('重试').click()
  await expect(line.getByRole('button', { name: /再次检查更新/ })).toHaveText('已是最新版')
  await expect(line.locator('.app-version-note')).toHaveCount(0)
  await expect(page.locator('.app-update')).toHaveCount(0)
  await shot(page, 'current')
  await page.evaluate(() => {
    ;(window as any).updateError = '无法连接 GitHub'
  })
  await line.getByRole('button', { name: /再次检查更新/ }).click()
  await expect(line.getByRole('alert')).toHaveText('无法连接 GitHub')
})
test('application update row and release notes fit each appearance', async ({ page }) => {
  test.setTimeout(60000)
  await page.setViewportSize({ width: 890, height: 680 })
  for (const theme of ['浅色', '深色', '晨雾', '星云', '潮汐']) {
    await page.getByRole('button', { name: '外观设置', exact: true }).first().click()
    await page.getByText(theme, { exact: true }).first().click()
    await profile(page)
    const line = page.locator('.app-version')
    await line.scrollIntoViewIfNeeded()
    await shot(page, theme + '-line')
    await line.getByText('检查更新').click()
    const dialog = page.locator('.app-update')
    await expect(dialog).toBeVisible()
    await shot(page, theme)
    expect(
      await dialog.evaluate(
        (el) => el.scrollWidth <= el.clientWidth && el.scrollHeight <= el.clientHeight + 2,
      ),
    ).toBe(true)
    await dialog.getByText('稍后再说').click()
  }
})
