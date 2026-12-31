import { test, expect } from '@playwright/test'
import { mockIpc } from './ipc'
test('username-only sign in, inline help and keyboard submit', async ({ page }) => {
  await mockIpc(page)
  await page.addInitScript(() => {
    ;(window as any).locked = true
  })
  await page.goto('/')
  const user = page.getByPlaceholder('用户名')
  await expect(page.locator('input[type=password]')).toHaveCount(0)
  await expect(page.getByRole('button', { name: '登录' })).toBeDisabled()
  await user.fill(' dev ')
  const tip = page.locator('.account-tip')
  await expect(tip).toHaveCount(0)
  await page.getByLabel('用户名说明').hover()
  await expect(tip).toContainText('与另一台设备配对后，可同步配置')
  if (process.env.PT_REVIEW)
    await page.screenshot({
      path: process.env.PT_REVIEW + '/login-' + test.info().project.name + '.png',
    })
  await page.mouse.move(5, 5)
  await expect(tip).toHaveCount(0)
  await user.press('Enter')
  await expect(page.locator('.station-row').first()).toBeVisible()
  expect(await page.evaluate(() => (window as any).accountRequest)).toEqual({
    action: 'enter',
    username: 'dev',
  })
})
