import type { Locator, Page } from '@playwright/test'
export async function dockRight(page: Page, row: Locator, bottom = false) {
  await row.scrollIntoViewIfNeeded()
  const a = (await row.boundingBox())!,
    b = (await page.locator('.pane.active').first().boundingBox())!
  await page.mouse.move(a.x + a.width / 3, a.y + a.height / 2)
  await page.mouse.down()
  await page.mouse.move(b.x + b.width * (bottom ? 0.5 : 0.91), b.y + b.height * (bottom ? 0.91 : 0.5), {
    steps: 16,
  })
  await page.waitForTimeout(45)
  await page.mouse.up()
}
