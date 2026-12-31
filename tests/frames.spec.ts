import { test, expect } from '@playwright/test'
import { mockIpc, splitLegacy } from './ipc'

test('neither pane flashes or exposes the native divider across settings and fragmented PTY redraws', async ({
  page,
}) => {
  await mockIpc(page)
  await page.setViewportSize({ width: 1503, height: 955 })
  await page.goto('/')
  await page.locator('.welcome-add').click()
  await page.locator('.quick-host:enabled').first().click()
  await page.evaluate(() => {
    const w = window as any
    const ipc = w.__TAURI_INTERNALS__,
      invoke = ipc.invoke
    const redraw = new Map<string, (h: number, w: number, part?: boolean) => void>()
    w.samples = []
    w.resizes = []
    ipc.invoke = async (name: string, args: any, opts: any) => {
      if (name === 'attach') {
        const { rows, cols, channelId } = args.request
        let initial = true,
          height = rows,
          width = cols
        const right = redraw.size === 1
        const paint = (h: number, w: number, partial = false) => {
          height = h || height
          width = w || width
          const rule = '─'.repeat(Math.max(9, width - 1))
          const content = Array.from(
            { length: right ? height - 6 : Math.min(16, height - 6) },
            (_, i) => '• Test row ' + i,
          )
          const lines = [
            ...content,
            '  Local  ^x b cycle',
            '',
            rule,
            '› Ask Codex to do anything',
            rule,
            '  GPT-6.3 Astra medium · ~/Project',
          ]
          // A stale wider tmux frame wraps the end of its rule onto the
          // next line. Reproduce the dim prompt offset seen in a real resize.
          if (partial && !right) lines[lines.length - 3] = '─› Ask Codex to do anything'
          const message =
            (initial ? '\x1b[?1049h' : '') +
            '\x1b[2J\x1b[H' +
            (partial && right ? lines.slice(0, -3) : lines).join('\r\n') +
            '\x1b[' +
            (lines.length - 2) +
            (partial && !right ? ';11H' : ';3H')
          args.data.onmessage(new TextEncoder().encode(message).buffer)
          initial = false
        }
        redraw.set(channelId, paint)
        paint(rows, cols)
        return
      }
      if (name === 'resize_terminal') {
        const paint = redraw.get(args.id)!
        w.resizes.push([args.rows, args.cols])
        setTimeout(() => {
          paint(args.rows, args.cols)
          setTimeout(() => paint(0, 0, true), 25)
          setTimeout(() => paint(0, 0), w.slow ? 520 : 155)
        }, 45)
        return
      }
      return invoke(name, args, opts)
    }
    w.partial = (value: boolean) => Array.from(redraw.values())[1](0, 0, value)
    w.watchFrames = () => {
      const original = [...document.querySelectorAll('.compose-input')]
      w.resizes = []
      function sample() {
        for (const [i, pane] of [...document.querySelectorAll('.pane')].entries()) {
          if (!pane.clientWidth) continue
          const screen = pane.querySelector('.screen')!,
            root = pane.querySelector('.xterm')!.getBoundingClientRect()
          const cut = Math.min(
            root.bottom,
            pane.querySelector('.compose-shell')?.getBoundingClientRect().top ?? root.bottom,
          )
          const exposed = [...pane.querySelectorAll('.xterm-rows > div')].some(
            (el) =>
              /─{8}/.test(el.textContent || '') &&
              el.getBoundingClientRect().top + 1 < cut &&
              getComputedStyle(el).visibility === 'visible',
          )
          w.samples.push({
            opacity: Number(getComputedStyle(screen).opacity),
            exposed,
            replaced: pane.querySelector('.compose-input') !== original[i],
          })
        }
        w.raf = requestAnimationFrame(sample)
      }
      sample()
    }
  })
  await page.getByLabel('返回工作区', { exact: true }).click()
  await page.locator('[data-chat="chat0"]').first().click()
  await splitLegacy(page)
  await expect(page.locator('.compose-input')).toHaveCount(2)
  await page.locator('.active .compose-input').fill('保留草稿')
  await page.waitForTimeout(750)
  await page.getByText('外观设置', { exact: true }).click()
  await page.evaluate(() => (window as any).partial(true))
  await page.waitForTimeout(90)
  await page.evaluate(() => (window as any).watchFrames())
  await page.locator('.settings .back').click()
  await page.waitForTimeout(150)
  await page.evaluate(() => (window as any).partial(false))
  await page.waitForTimeout(380)
  const settingsWrites = await page.evaluate(() => (window as any).resizes.length)
  for (const size of [
    { width: 1503, height: 1070 },
    { width: 1380, height: 849 },
  ]) {
    await page.evaluate(() => {
      ;(window as any).slow = true
      window.dispatchEvent(new Event('panetide:resize-start'))
    })
    await page.setViewportSize(size)
    await page.waitForTimeout(165)
    await page.evaluate(() => window.dispatchEvent(new Event('panetide:resize-end')))
    await page.waitForTimeout(720)
  }
  const result = await page.evaluate(() => {
    const w = window as any
    cancelAnimationFrame(w.raf)
    return {
      frames: w.samples.length,
      fades: w.samples.filter((r: any) => r.opacity < 1).length,
      lines: w.samples.filter((r: any) => r.exposed).length,
      missing: w.samples.filter((r: any) => r.replaced).length,
      resizes: w.resizes.length,
    }
  })
  console.log('Split frame audit', JSON.stringify({ ...result, settingsWrites }))
  expect(result.frames).toBeGreaterThan(20)
  expect(result).toMatchObject({ fades: 0, lines: 0, missing: 0 })
  expect(settingsWrites).toBe(0)
  expect(result.resizes).toBe(4)
  await expect(page.locator('.active .compose-input')).toHaveValue('保留草稿')
})
