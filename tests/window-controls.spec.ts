import { expect, test, type Page } from '@playwright/test'
import { mockIpc, startChat } from './ipc'

test.use({ viewport: { width: 1100, height: 710 }, deviceScaleFactor: 2 })

async function shot(page: Page, name: string) {
  if (!process.env.PT_REVIEW) return
  const file = process.env.PT_REVIEW + '/' + name + '-' + test.info().project.name
  await page.screenshot({ path: file + '.png', animations: 'disabled' })
  await page.screenshot({ path: file + '-corner.png', clip: { x: 0, y: 0, width: 405, height: 86 } })
}
async function setup(page: Page, platform: string, gate = false) {
  await mockIpc(page)
  await page.addInitScript(
    ({ platform, gate }) => {
      const w = window as any
      w.desktopPlatform = platform
      w.locked = gate
    },
    { platform, gate },
  )
  await page.goto('/')
  await page.locator(gate ? '.account-gate' : '.app').waitFor()
  // Provide the targeting metadata after the browser-only store has loaded.
  await page.evaluate(() => {
    ;(window as any).__TAURI_INTERNALS__.metadata = { currentWindow: { label: 'main' } }
  })
}
for (const os of ['windows', 'linux']) {
  test(
    os + ' keeps the traffic lights aligned and operates only on the desktop window',
    async ({ page }) => {
      await setup(page, os)
      const lights = page.getByRole('group', { name: '窗口控制' })
      const marks = lights.locator('svg')
      await expect(lights.locator('button')).toHaveCount(3)
      const points = () =>
        marks.evaluateAll((els) =>
          els.map((el) => {
            const b = el.getBoundingClientRect()
            return [b.x + b.width / 2, b.y + b.height / 2, b.width, b.height]
          }),
        )
      const expected = [
        [16, 16, 14, 14],
        [39, 16, 14, 14],
        [62, 16, 14, 14],
      ]
      expect(await points()).toEqual(expected)
      await page.locator('.welcome-add').click()
      await page.locator('.quick-host:enabled').first().click()
      await page.getByRole('button', { name: '进入', exact: true }).click()
      await page.locator('.nav-actions > button').first().click()
      const pane = page.locator('.pane.active')
      await expect(pane.locator('.close-pane')).toHaveCount(0)
      await startChat(page)
      await expect(pane.locator('.thread-open-side')).toBeVisible()
      await expect(pane.locator('.close-pane')).toHaveCount(0)
      const field = pane.locator('textarea').first()
      await field.fill('草稿不随窗口操作丢失')
      await page.mouse.move(222, 420)
      await expect(marks.first()).toHaveCSS('opacity', '0')
      await shot(page, os + '-lights')
      await page.mouse.move(39, 16)
      for (const mark of await marks.all()) await expect(mark).toHaveCSS('opacity', '1')
      await shot(page, os + '-hover')
      await lights.getByLabel('最大化窗口').click()
      await lights.getByLabel('还原窗口').click()
      await lights.getByLabel('最小化窗口').click()
      await lights.getByLabel('关闭窗口').click({ position: { x: 4, y: 11 } })
      await expect(field).toHaveValue('草稿不随窗口操作丢失')
      await expect(field).toBeFocused()
      expect(await page.evaluate(() => (window as any).windowOps)).toEqual(
        ['toggle_maximize', 'toggle_maximize', 'minimize', 'close'].map((op) => [
          'plugin:window|' + op,
          'main',
        ]),
      )
      await page.getByLabel('折叠侧栏').click()
      await page.setViewportSize({ width: 800, height: 622 })
      await expect(page.getByLabel('展开侧栏').first()).toBeVisible()
      expect(await points()).toEqual(expected)
      expect((await pane.locator('.layout-trigger').boundingBox())!.x).toBeGreaterThan(75)
      await shot(page, os + '-collapsed')
      await page.getByLabel('展开侧栏').first().click()
      await page.getByText('外观设置', { exact: true }).first().click()
      await page.getByText('深色', { exact: true }).first().click()
      expect(await points()).toEqual(expected)
      await lights.getByLabel('最小化窗口').focus()
      await expect(marks.first()).toHaveCSS('opacity', '1')
      await shot(page, os + '-dark')
    },
  )
  test(os + ' allows closing the signed-out window', async ({ page }) => {
    await setup(page, os, true)
    await page.getByRole('button', { name: '关闭窗口' }).click()
    expect(await page.evaluate(() => (window as any).windowOps)).toEqual([
      ['plugin:window|close', 'main'],
    ])
    await shot(page, os + '-login')
  })
}
test('macOS keeps native window controls and a single pane has no remove button', async ({ page }) => {
  await setup(page, 'macos')
  await expect(page.locator('.window-lights')).toHaveCount(0)
  await page.locator('.nav-actions > button').first().click()
  await expect(page.locator('.pane.active')).toBeVisible()
  await expect(page.locator('.close-pane')).toHaveCount(0)
})
