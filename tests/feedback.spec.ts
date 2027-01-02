import { expect, test } from '@playwright/test'
import { mockIpc } from './ipc'
test('reveal first usable surface only, and retry the local startup failure', async ({ page }) => {
  await mockIpc(page)
  await page.addInitScript(() => {
    const w = window as any
    if (!sessionStorage.getItem('tryagain')) w.entryFailure = '数据目录不可用'
    else
      w.desktopBarrier = new Promise<void>((ok) => {
        w.releaseDesktop = ok
      })
  })
  await page.goto('/')
  await expect(page.getByRole('alert')).toHaveText('数据目录不可用')
  await expect.poll(() => page.evaluate(() => (window as any).revealed)).toBe('launch-error')
  if (process.env.PT_REVIEW)
    await page.screenshot({ animations: 'disabled', path: process.env.PT_REVIEW + '/launch-error.png' })
  await page.evaluate(() => sessionStorage.setItem('tryagain', '1'))
  await Promise.all([page.waitForEvent('load'), page.getByRole('button', { name: '重试' }).click()])
  await expect(page.locator('.splash, .brand-mark, .launch-error, .account-gate')).toHaveCount(0)
  expect(await page.evaluate(() => (window as any).revealed)).toBeUndefined()
  await page.evaluate(() => (window as any).releaseDesktop())
  await expect.poll(() => page.evaluate(() => (window as any).revealed)).toMatch(/^app/)
})
test('the Windows runtime is only checked by a manual check, when there is no application upgrade', async ({
  page,
}) => {
  await mockIpc(page)
  await page.addInitScript(() => {
    const w = window as any
    w.desktopPlatform = 'windows'
    w.displayChanged = true
  })
  await page.goto('/')
  await page.locator('.profile-nav>button').first().click()
  const app = page.locator('.app-version')
  await expect(app).toBeVisible()
  expect(await page.evaluate(() => (window as any).displayChecks)).toBeUndefined()
  await app.getByText('检查更新').click()
  await expect(app).toContainText('显示组件已更新，下次启动生效')
  expect(await page.evaluate(() => (window as any).displayChecks)).toBe(1)
})
test('compact update failure and long diagnostics are legible in all five palettes', async ({
  page,
}) => {
  test.setTimeout(75000)
  await page.setViewportSize({ width: 800, height: 628 })
  await mockIpc(page)
  await page.goto('/')
  await page.evaluate(() => {
    const w = window as any
    w.updateError = [
      '无法连接 GitHub，请检查网络。',
      'ETIMEDOUT · api.github.com:443',
      'GET /repos/bolifa556/PaneTide/releases/latest',
      'Authorization: Bearer private-example',
    ].join('\n')
    Object.defineProperty(navigator, 'clipboard', {
      configurable: true,
      value: {
        writeText: async (t: string) => {
          w.copiedDetails = t
        },
      },
    })
  })
  for (const theme of ['浅色', '深色', '晨雾', '星云', '潮汐']) {
    await page.getByRole('button', { name: '外观设置', exact: true }).first().click()
    await page.getByText(theme, { exact: true }).first().click()
    await page.locator('.profile-nav>button').first().click()
    const line = page.locator('.app-version')
    if (theme === '浅色') await line.getByText('检查更新').click()
    const toggle = line.getByRole('button', { name: '查看详细信息' })
    await expect(toggle).toHaveAttribute('aria-expanded', 'false')
    await toggle.click()
    await expect(toggle).toHaveAttribute('aria-expanded', 'true')
    await expect(line.locator('.failure-details')).toContainText('Authorization: Bearer private-example')
    await line.getByLabel('复制详情').click()
    const copied = await page.evaluate(() => (window as any).copiedDetails)
    expect(copied).toContain('ETIMEDOUT')
    expect(copied).toBe(await page.evaluate(() => (window as any).updateError))
    await line.evaluate((el) =>
      el
        .getAnimations({ subtree: true })
        .filter((a) => a.effect?.getTiming().iterations === 1)
        .forEach((a) => a.finish()),
    )
    await line.scrollIntoViewIfNeeded()
    const area = await line.locator('.failure-details').evaluate((el) => ({
      overflow: el.scrollWidth - el.clientWidth,
      x: el.getBoundingClientRect().right,
    }))
    expect(area.overflow).toBeLessThan(2)
    expect(area.x).toBeLessThanOrEqual(800)
    if (process.env.PT_REVIEW)
      await line.screenshot({ path: process.env.PT_REVIEW + '/diagnostic-' + theme + '.png' })
    const stressed = await line.locator('.failure-details code').evaluate((el) => {
      const original = el.textContent
      el.textContent = 'x'.repeat(3000)
      const overflow = el.parentElement!.scrollWidth - el.parentElement!.clientWidth
      el.textContent = original
      return overflow
    })
    expect(stressed).toBeLessThan(2)
    await toggle.click()
  }
})
