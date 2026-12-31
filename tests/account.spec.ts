import { test, expect } from '@playwright/test'
import { mockIpc } from './ipc'
test('local account gate protects the workspace', async ({ page }) => {
  await mockIpc(page)
  await page.addInitScript(() => {
    ;(window as any).locked = true
  })
  await page.goto('/')
  await page.getByPlaceholder('用户名').fill('mac')
  await expect(page.getByText(/首次使用此用户名/)).toBeVisible()
  if (process.env.PANETIDE_TEST_SHOTS && test.info().project.name === 'mac-webkit')
    await page.screenshot({ path: process.env.PANETIDE_TEST_SHOTS + '/account.png' })
  const pass = page.getByPlaceholder('密码')
  for (const value of ['', 'a', '  ', '中'.repeat(400)]) {
    await pass.fill(value)
    await expect(pass).toHaveValue(value)
    expect(await pass.evaluate((e: HTMLInputElement) => e.checkValidity())).toBe(true)
  }
  await page.getByRole('button', { name: '显示密码' }).click()
  await expect(pass).toHaveAttribute('type', 'text')
  await page.getByRole('button', { name: '隐藏密码' }).click()
  await page.getByPlaceholder('用户名').fill('dev')
  await page.getByPlaceholder('密码').fill('notright')
  await page.getByText('进入', { exact: true }).click()
  await expect(page.getByRole('alert')).toContainText('密码不正确')
  await expect(pass).toHaveAttribute('aria-invalid', 'true')
  if (process.env.PT_REVIEW)
    await page.screenshot({
      animations: 'disabled',
      path: process.env.PT_REVIEW + '/password-error.png',
    })
  await expect(page.locator('.station-row')).toHaveCount(0)
  await page.getByPlaceholder('密码').fill('panetidesmoke')
  await expect(pass).not.toHaveAttribute('aria-invalid', 'true')
  await page.getByText('进入', { exact: true }).click()
  await expect(page.locator('.station-row').first()).toBeVisible()
})
