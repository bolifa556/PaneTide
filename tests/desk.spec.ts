import { test, expect, type Page } from '@playwright/test'
import { leaveSettings, mockIpc, startChat } from './ipc'
async function shot(page: Page, name: string) {
  if (process.env.PT_REVIEW && test.info().project.name === 'mac-webkit') {
    await page.mouse.move(12, 16)
    await page.waitForTimeout(260)
    await page.screenshot({ path: process.env.PT_REVIEW + '/' + name + '.png' })
  }
}
async function login(page: Page) {
  await mockIpc(page)
  await page.goto('/')
  await page.locator('.welcome-add').click()
  await page.locator('.quick-host:enabled').first().click()
  await leaveSettings(page)
}
const newDraft = (page: Page) => page.locator('.nav-actions > button').first().click()
async function appearance(page: Page, name: string) {
  await page.getByRole('button', { name: '外观设置', exact: true }).first().click()
  await page.getByText(name, { exact: true }).first().click()
  await page.keyboard.press('Escape')
}
const model = (page: Page) => page.locator('.pane.active .thread-main .model-trigger')
const composer = (page: Page) => page.locator('.pane.active .thread-main textarea')
const item = (page: Page, text: string) =>
  page.locator('.model-options .model-option').getByText(text, { exact: true })

test('model card, service tier, per-model effort and compact ordered menu stay open', async ({
  page,
}) => {
  await page.addInitScript(() => {
    ;(window as any).extraModels = 26
  })
  await login(page)
  await newDraft(page)
  await appearance(page, '浅色')
  const input = composer(page)
  await input.fill('请核对一下当前项目中的文件。')
  await expect(model(page)).toContainText('GPT-6.3 Astra中')
  await expect(page.locator('.new-chat .permission-button')).toContainText('只读')
  await expect(page.locator('.new-chat .mode-button')).toContainText('Default')
  await model(page).click()
  const card = page.locator('.model-flyout')
  const fast = card.getByRole('button', { name: '快速模式' })
  const name = card.locator('.model-name')
  const meter = card.getByLabel('思考强度', { exact: true })
  await expect(card.locator('.model-strength')).toHaveText('中')
  await shot(page, 'model-card')
  const box = await card.boundingBox(),
    strength = await card.locator('.model-strength').boundingBox()
  expect(Math.abs(box!.x + box!.width / 2 - strength!.x - strength!.width / 2)).toBeLessThan(2)
  await fast.click()
  await expect(fast).toHaveAttribute('aria-pressed', 'true')
  await expect(model(page).getByLabel('Fast')).toBeVisible()
  await meter.press('ArrowRight')
  await expect(card.locator('.model-strength')).toHaveText('高')
  await card.locator('.persistent').click()
  await expect(card.locator('.model-strength')).toHaveText('Persistent')
  await card.locator('.persistent').click()
  await expect(card.locator('.model-strength')).toHaveText('高')
  await name.click()
  await expect(card.locator('small,[aria-label="返回思考强度"]')).toHaveCount(0)
  await expect(card.locator('.model-option').first()).toContainText('GPT-6.3 Astra')
  await expect(card.locator('.model-option').first()).toHaveCSS('background-color', 'rgba(0, 0, 0, 0)')
  await expect(card.locator('.model-option[aria-pressed=true] .lucide-check')).toHaveCount(1)
  await shot(page, 'model-list')
  expect((await card.boundingBox())!.width).toBeCloseTo(box!.width, 0)
  await item(page, 'Test Next').click()
  await expect(card.locator('.tier,.persistent')).toHaveCount(0)
  await expect(card.locator('.effort-track i')).toHaveCount(2)
  await meter.press('Home')
  await name.click()
  await item(page, 'GPT-6.3 Astra').click()
  await expect(card.locator('.model-strength')).toHaveText('高')
  await name.click()
  await item(page, 'Test model 23').click()
  await name.click()
  await expect
    .poll(() => page.locator('.model-options').evaluate((n) => n.scrollTop))
    .toBeGreaterThan(100)
  await page.keyboard.press('Escape')
  await model(page).click()
  await name.click()
  const chosen = card.locator('.model-option[aria-pressed=true]')
  await expect(chosen).toHaveText('Test model 23')
  await expect(chosen).toBeInViewport({ ratio: 0.98 })
  await expect(card.locator('.model-option').nth(25)).toHaveText('Test model 23')
  await expect(card.locator('.model-option').first()).toHaveText('GPT-6.3 Astra')
  await page.keyboard.press('Escape')
  expect(await page.evaluate(() => (window as any).launchCalls || [])).toEqual([])
  await input.press('Enter')
  await expect
    .poll(() => page.evaluate(() => (window as any).inputs?.find((m: any) => m.op === 'send')))
    .toMatchObject({ model: 'extra-23', access: 'read', mode: 'default', effort: 'high' })
  await newDraft(page)
  await expect(model(page)).toContainText('Test model 23高')
})
test('first live model is resolved without starting an agent at draft time, and changes never raise permissions', async ({
  page,
}) => {
  await page.addInitScript(() => {
    ;(window as any).noPreview = true
  })
  await login(page)
  await newDraft(page)
  await expect(page.locator('.new-chat .permission-button')).toContainText('只读')
  await expect(page.locator('.new-chat .mode-button')).toContainText('Default')
  await expect(page.locator('.new-chat .pending-model')).toHaveText('自动选择 中')
  await composer(page).fill('验证第一次发送')
  expect(await page.evaluate(() => (window as any).launchCalls || [])).toEqual([])
  await composer(page).press('Enter')
  await expect
    .poll(() => page.evaluate(() => (window as any).inputs?.find((m: any) => m.op === 'send')))
    .toMatchObject({ model: 'gpt-6.3-astra', access: 'read', mode: 'default', effort: 'medium' })
})
test('ACP swaps the reported controls after picking a model and never guesses a speed', async ({
  page,
}) => {
  await login(page)
  await newDraft(page)
  await startChat(page)
  await page.evaluate(() => {
    const w = window as any
    const model = {
      field: 'model',
      key: 'option:native',
      value: 'one',
      choices: [
        { value: 'one', label: 'One' },
        { value: 'two', label: 'Two' },
      ],
    }
    const effort = {
      field: 'effort',
      key: 'option:level',
      value: 'light',
      choices: [
        { value: 'light', label: '浅' },
        { value: 'deep', label: '深入' },
      ],
    }
    w.emitChat({ type: 'loaded', capabilities: {} })
    w.emitChat({ type: 'controls', fields: [model, effort] })
    w.onInput = (command: any, emit: any) => {
      if (command.op !== 'configure') return
      if (command.field === model.key) model.value = command.value
      else if (command.field === effort.key) effort.value = command.value
      emit({ type: 'controls', fields: model.value === 'one' ? [model, effort] : [model] })
      return true
    }
  })
  await model(page).click()
  await expect(page.locator('.model-strength')).toHaveText('浅')
  await expect(page.locator('.tier,.persistent')).toHaveCount(0)
  await page.locator('.effort-slider input').press('ArrowRight')
  await expect(page.locator('.model-strength')).toHaveText('深入')
  await page.locator('.model-name').click()
  await item(page, 'Two').click()
  await expect(model(page)).toHaveText('Two')
  await expect(page.locator('.model-strength,.tier,.effort-slider')).toHaveCount(0)
  await page.keyboard.press('Escape')
  await model(page).click()
  await expect(page.locator('.model-options')).toBeVisible()
  await expect(page.locator('.model-option').first()).toHaveText('One')
})

test('review every draft theme with project, attachment, pressed state and content heading', async ({
  page,
}) => {
  test.setTimeout(60000)
  await login(page)
  await newDraft(page)
  await expect(page.locator('.draft-greeting')).toContainText('我们要构建什么？')
  await expect(model(page)).toContainText('GPT-6.3')
  await page.setViewportSize({ width: 1320, height: 884 })
  const bar = page.locator('.pane.active .pane-bar')
  const stamp = page.locator('.pane.active .agent-stamp')
  const box = page.locator('.pane.active .thread-editor')
  const pills = page.locator('.new-chat .pt-toolbar')
  const token = async () => page.evaluate(() => document.documentElement.dataset.theme)
  const names = ['星云', '晨雾', '潮汐', '浅色', '深色']
  for (const theme of names) {
    await appearance(page, theme)
    await composer(page).focus()
    await expect(box).toBeVisible()
    const top = await bar.boundingBox(),
      label = await stamp.boundingBox()
    expect(Math.abs(label!.y + label!.height / 2 - top!.y - top!.height / 2)).toBeLessThan(2)
    const text = page.locator('.draft-greeting h2')
    const reading = await page.locator('.new-chat .pt-reading').boundingBox()
    const words = await text.boundingBox()
    expect(Math.abs(words!.x + words!.width / 2 - reading!.x - reading!.width / 2)).toBeLessThan(2)
    await shot(page, 'draft-' + (await token()))
  }
  await appearance(page, '浅色')
  await page.getByRole('button', { name: 'PaneTide设计', exact: true }).hover()
  await page.getByLabel('新建对话 PaneTide设计', { exact: true }).click()
  await expect(page.locator('.draft-greeting h2 span').first()).toHaveText('PaneTide设计')
  await shot(page, 'draft-project')
  const data = await page.evaluate(() => {
    const c = document.createElement('canvas')
    c.width = 320
    c.height = 300
    const ctx = c.getContext('2d')!
    return ['#d4dfef', '#f9e7d9', '#dee9e4'].map((color, i) => {
      ctx.fillStyle = color
      ctx.fillRect(0, 0, 320, 300)
      ctx.fillStyle = '#555967'
      ctx.font = '32px sans-serif'
      ctx.fillText(['布局草图', '排版说明', '字体对照'][i], 36, 104)
      ctx.fillStyle = '#777d8c'
      ctx.font = '18px sans-serif'
      ctx.fillText('PaneTide  /  0' + (i + 1), 36, 148)
      return c.toDataURL().split(',')[1]
    })
  })
  await page.locator('.pane.active .new-chat input[type=file]').setInputFiles(
    data.map((s, i) => ({
      name: '对照' + i + '.png',
      mimeType: 'image/png',
      buffer: Buffer.from(s, 'base64'),
    })),
  )
  await composer(page).fill('请看这三张图，整理一下最适合这个项目的排版方案。')
  await expect(box.locator('.composer-file img')).toHaveCount(3)
  await expect(box.locator('.composer-file img').first()).toHaveCSS('width', '120px')
  for (const theme of names) {
    await appearance(page, theme)
    await composer(page).focus()
    await expect(composer(page)).toHaveValue(/请看这三张图/)
    await expect(pills.locator('.thread-send')).toBeEnabled()
    await shot(page, 'input-' + (await token()))
    const root = process.env.PT_REVIEW
    if (root && test.info().project.name === 'mac-webkit')
      await box.screenshot({ path: root + '/editor-' + (await token()) + '.png' })
  }
  await appearance(page, '浅色')
  const add = pills.locator('.pt-add-trigger')
  const a = await add.boundingBox()
  await page.mouse.move(a!.x + 2, a!.y + a!.height / 2)
  await page.mouse.down()
  expect(await add.evaluate((el) => getComputedStyle(el).boxShadow)).toContain('inset')
  expect(await add.boundingBox()).toEqual(a)
  await page.mouse.up()
  await page.keyboard.press('Escape')
  await model(page).click()
  await shot(page, 'input-picker')
  await page.keyboard.press('Escape')
  await page.setViewportSize({ width: 842, height: 640 })
  await expect(box.locator('.composer-file img').first()).toHaveCSS('width', '96px')
  await page.setViewportSize({ width: 682, height: 566 })
  await expect(box.locator('.composer-file img').first()).toHaveCSS('width', '72px')
  await expect.poll(() => pills.evaluate((el) => el.scrollWidth - el.clientWidth)).toBeLessThanOrEqual(1)
  await expect(page.locator('.project-info')).toHaveCount(0)
  await shot(page, 'draft-narrow')
  expect(await page.evaluate(() => (window as any).launchCalls || [])).toEqual([])
})
test('existing chat keeps the agent next to the title and separate from the companion button', async ({
  page,
}) => {
  await login(page)
  await newDraft(page)
  await startChat(page)
  await page.getByLabel('对话面板', { exact: true }).click()
  await page.getByRole('button', { name: '新建侧边聊天' }).click()
  await expect(page.locator('.thread-companion textarea')).toBeVisible()
  const agent = await page.locator('.pane-bar .agent-stamp').boundingBox()
  const button = await page.getByLabel('对话面板', { exact: true }).boundingBox()
  expect(Math.abs(agent!.y + agent!.height / 2 - button!.y - button!.height / 2)).toBeLessThan(2)
  expect(agent!.x + agent!.width).toBeLessThan(
    (await page.locator('.thread-companion').boundingBox())!.x,
  )
  await shot(page, 'main-and-side')
})

test('setting menus stay anchored and opaque, support keyboard and avoid the window edge', async ({
  page,
}) => {
  await login(page)
  await appearance(page, '浅色')
  const button = (name: string) => page.getByRole('button', { name, exact: true })
  const menu = page.locator('.menu.setting-options')
  const placement = async (name: string) => {
    await expect(menu).toBeVisible()
    await expect(menu).toHaveCSS('background-color', 'rgb(255, 255, 255)')
    const area = await menu.boundingBox(),
      b = await button(name).boundingBox()
    expect(area!.y >= b!.y + b!.height || b!.y >= area!.y + area!.height).toBe(true)
    expect(area!.y).toBeGreaterThanOrEqual(0)
    expect(area!.y + area!.height).toBeLessThanOrEqual(page.viewportSize()!.height)
    expect(area!.x + area!.width).toBeLessThanOrEqual(page.viewportSize()!.width)
  }
  await button('设备管理').click()
  await button('中继服务').click()
  await expect(page.getByRole('menuitemradio', { name: '关闭' })).toHaveAttribute('aria-checked', 'true')
  await shot(page, 'network-menu')
  await placement('中继服务')
  await page.keyboard.press('Escape')
  await expect(menu).toHaveCount(0)
  await expect(button('中继服务')).toHaveText('关闭')
  await page.setViewportSize({ width: 856, height: 534 })
  await button('中继服务').scrollIntoViewIfNeeded()
  await button('中继服务').press('ArrowDown')
  await expect(page.getByRole('menuitemradio', { name: '关闭' })).toBeFocused()
  await placement('中继服务')
  await page.keyboard.press('ArrowDown')
  await expect(page.getByRole('menuitemradio', { name: '免费公共中继' })).toBeFocused()
  await page.keyboard.press('Enter')
  await expect(button('中继服务')).toHaveText('免费公共中继')
  await button('外观设置').click()
  await button('代码与终端字体').click()
  await button('字体').click()
  await expect(menu).toBeVisible()
  await page.getByRole('menuitemradio', { name: 'Menlo' }).click()
  await expect(button('字体')).toHaveText('Menlo')
})

test('each appearance uses the same palette for the sidebar and the welcome mark', async ({ page }) => {
  await login(page)
  await page.getByRole('button', { name: '返回首页', exact: true }).click()
  const hues = new Set<string>()
  for (const theme of ['星云', '晨雾', '潮汐', '浅色', '深色']) {
    await appearance(page, theme)
    const mark = page.locator('.empty .brand-mark')
    await expect(mark).toBeVisible()
    const [icon, rail, mask, key] = await mark.evaluate((el) => [
      getComputedStyle(el).backgroundImage,
      getComputedStyle(document.querySelector('.brand-home')!, '::before').backgroundImage,
      getComputedStyle(el).maskImage,
      document.documentElement.dataset.theme!,
    ])
    expect(icon).toEqual(rail)
    expect(mask).toContain('panetide.svg')
    hues.add(icon)
    await shot(page, 'welcome-' + key)
  }
  expect(hues.size).toBe(5)
})

test('meter and persistent duration match the active palette and keep up with a live turn', async ({
  page,
}) => {
  test.setTimeout(50000)
  await login(page)
  await newDraft(page)
  await startChat(page)
  await model(page).click()
  await page.locator('.persistent').click()
  await page.keyboard.press('Escape')
  await expect(model(page)).toContainText('Persistent')
  const input = composer(page)
  const meter = page.getByRole('meter', { name: '背景信息窗口' })
  const tip = page.locator('.pt-meter-tip')
  const ticker = page.locator('.pt-persistent')
  const fire = async (event: Record<string, unknown>) =>
    page.evaluate((e) => (window as any).emitChat(e), event)
  await fire({ type: 'working', turnId: 'long', elapsedMs: 2811000 })
  await fire({ type: 'usage', used: 215000, size: 475000 })
  await expect(ticker).toContainText('处理中')
  await expect(ticker.locator('time')).toHaveText(/46分钟 5[1-9]秒/)
  const backgrounds = new Set<string>()
  for (const name of ['浅色', '星云', '晨雾', '潮汐', '深色']) {
    await appearance(page, name)
    await expect(input).toBeEnabled()
    await meter.hover()
    await expect(page.getByRole('tooltip')).toContainText('45% 已用（剩余 55%）')
    await expect(page.getByRole('tooltip')).toContainText('已用 215k 标记，共 475k')
    await expect(meter).toHaveAttribute('aria-valuenow', '45')
    const ratio = await tip.evaluate((t) => {
      const s = getComputedStyle(t),
        rgb = (v: string) => v.match(/[\d.]+/g)!.map(Number)
      function luminance(input: string) {
        const c = rgb(input)
          .slice(0, 3)
          .map((x) => (x <= 10 ? x / 3294.6 : ((x / 255 + 0.055) / 1.055) ** 2.4))
        return c[0] * 0.2126 + c[1] * 0.7152 + c[2] * 0.0722 + 0.05
      }
      const a = luminance(s.color),
        b = luminance(s.backgroundColor)
      return {
        contrast: Math.max(a, b) / Math.min(a, b),
        background: s.backgroundColor,
        theme: document.documentElement.dataset.theme,
      }
    })
    expect(ratio.contrast).toBeGreaterThan(8)
    backgrounds.add(ratio.background)
    const box = (await page.locator('.thread-editor').boundingBox())!
    const lead = (await ticker.boundingBox())!
    const bubble = (await tip.boundingBox())!
    const wheel = (await meter.boundingBox())!
    expect(Math.abs(bubble.x + bubble.width / 2 - wheel.x - wheel.width / 2)).toBeLessThan(2)
    expect(Math.abs(bubble.height - 70)).toBeLessThan(1)
    expect(bubble.y + bubble.height).toBeLessThanOrEqual(wheel.y + 1)
    expect(lead.y + lead.height).toBeLessThan(box.y - 4)
    if (process.env.PT_REVIEW && test.info().project.name === 'mac-webkit') {
      await page.waitForTimeout(165)
      await page.screenshot({
        path: process.env.PT_REVIEW + '/context-' + ratio.theme + '.png',
        clip: { x: box.x - 16, y: lead.y - 10, width: box.width + 32, height: box.height + 64 },
      })
    }
    await page.mouse.move(16, 16)
    await expect(tip).toHaveCount(0)
  }
  expect(backgrounds.size).toBe(5)
  const before = await ticker.locator('time').textContent()
  await expect(ticker.locator('time')).not.toHaveText(before!)
  await page.setViewportSize({ width: 668, height: 524 })
  await input.fill('补一句')
  await expect(meter).toBeVisible()
  await expect(model(page)).toBeVisible()
  const editor = page.locator('.thread-editor')
  for (const width of [368, 315, 265, 240, 220]) {
    await editor.evaluate((el, width) => (el.style.width = width + 'px'), width)
    await expect(meter).toBeVisible()
    const b = (await meter.boundingBox())!
    const stop = (await page.getByLabel('发送', { exact: true }).boundingBox())!
    expect(stop.x).toBeGreaterThanOrEqual(b.x + b.width)
    expect(
      await page.locator('.pt-toolbar').evaluate((el) => el.scrollWidth - el.clientWidth),
    ).toBeLessThan(2)
  }
  await editor.evaluate((el) => el.style.removeProperty('width'))
  await meter.focus()
  await expect(page.getByRole('tooltip')).toContainText('剩余 55%')
  await expect
    .poll(() => page.locator('.pt-toolbar').evaluate((el) => el.scrollWidth - el.clientWidth))
    .toBeLessThan(2)
  await fire({ type: 'usage', used: 2400, size: 475000 })
  await expect(page.getByRole('tooltip')).toContainText('1% 已用（剩余 99%）')
  await fire({ type: 'usage' })
  await expect(meter).toHaveCount(0)
  await expect(tip).toHaveCount(0)
  await fire({ type: 'done', turnId: 'long', status: 'completed' })
  await expect(ticker).toHaveCount(0)
  await expect(input).toHaveValue('补一句')
  await fire({
    type: 'loaded',
    busy: true,
    turnId: 'again',
    elapsedMs: 3801000,
    config: { model: 'gpt-6.3-astra', effort: 'persistent' },
  })
  await expect(ticker).toHaveText(/1小时 3分钟/)
  await fire({ type: 'done', turnId: 'again', status: 'interrupted' })
  await expect(ticker).toHaveCount(0)
})

test('a cold ACP launch applies only live defaults, model first, and drops stale draft options', async ({
  page,
}) => {
  await mockIpc(page)
  await page.goto('/')
  await page.evaluate(() => {
    const w = window as any
    w.agents = [
      { kind: 'opencode', name: 'OpenCode', version: '2.6.7', path: '/opt/opencode', problem: '' },
    ]
    const field = (kind: string, current: string, items: string[]) => ({
      field: kind,
      key: 'option:' + kind,
      value: current,
      choices: items.map((value) => ({ value, label: value })),
    })
    const mode = field('mode', 'other', ['default', 'other'])
    const security = field('permission', 'ask', ['ask', 'read-only'])
    const model = field('model', 'Beta', ['Alpha', 'Beta'])
    const speed = field('speed', 'standard', ['standard', 'fast'])
    let effort = field('effort', 'deep', ['deep', 'light'])
    const options = () => [mode, security, model, effort, ...(model.value === 'Alpha' ? [speed] : [])]
    w.transcript = [{ type: 'controls', fields: options() }]
    w.events = []
    w.onInput = (msg: any, send: any) => {
      if (msg.op === 'configure') {
        const target = options().find((f) => f.key === msg.field)!
        w.events.push([msg.field, msg.value])
        target.value = msg.value
        if (msg.field === model.key) effort = field('effort', 'low', ['low', 'medium', 'high'])
        send({ type: 'controls', fields: options() })
        return true
      }
      if (msg.op === 'send') {
        w.events.push(['send', msg.text])
        send({ type: 'accepted', requestId: msg.requestId })
        send({ type: 'done', status: 'completed' })
        return true
      }
    }
  })
  await page.locator('.welcome-add').click()
  await page.locator('.quick-host:enabled').first().click()
  await leaveSettings(page)
  await newDraft(page)
  await expect(composer(page)).toHaveAttribute('placeholder', '询问 OpenCode')
  await expect(page.locator('.pending-model')).toHaveText('读取模型与配置')
  await expect(
    page.locator('.permission-button,.mode-button,.model-trigger:not(.pending-model)'),
  ).toHaveCount(0)
  expect(await page.evaluate(() => (window as any).stats.attach)).toBe(0)
  await composer(page).fill('开始')
  await composer(page).press('Enter')
  await expect
    .poll(() => page.evaluate(() => (window as any).events))
    .toEqual([
      ['option:model', 'Alpha'],
      ['option:mode', 'default'],
      ['option:permission', 'read-only'],
      ['option:effort', 'medium'],
      ['send', '开始'],
    ])
  await newDraft(page)
  await expect(model(page)).toContainText('Alpha中')
  await model(page).click()
  await expect(page.locator('.tier')).toBeVisible()
  await page.locator('.model-name').click()
  await item(page, 'Beta').click()
  await expect(model(page)).toHaveText('Beta')
  await expect(page.locator('.model-strength,.tier,.effort-slider')).toHaveCount(0)
  await expect(page.locator('.pane.active .permission-button')).toHaveText('只读')
  await expect(page.locator('.pane.active .mode-button')).toHaveText('default')
  expect(await page.evaluate(() => (window as any).events.length)).toBe(5)
})

test('textarea follows pane width without another keystroke or writing a grey suggestion', async ({
  page,
}) => {
  await login(page)
  await newDraft(page)
  const field = composer(page)
  const content = '这里写下一段较长的项目说明，检查换行后的高度以及恢复宽窗口时的收缩效果。'.repeat(2)
  await field.fill(content)
  const read = () =>
    field.evaluate((el) => ({ h: el.clientHeight, overflow: el.scrollHeight - el.clientHeight }))
  const wide = await read()
  await page.setViewportSize({ width: 678, height: 850 })
  await expect.poll(async () => (await read()).h).toBeGreaterThan(wide.h + 20)
  expect((await read()).overflow).toBeLessThan(2)
  await page.setViewportSize({ width: 1320, height: 850 })
  await expect.poll(async () => (await read()).h).toBe(wide.h)
  await expect(field).toHaveValue(content)
  await field.clear()
  await startChat(page)
  await page.setViewportSize({ width: 700, height: 730 })
  await field.focus()
  const before = await read()
  const suggestion = '检查主要功能、相关的接口调用方式和对应的文档，然后把结果发给我。'.repeat(2)
  await page.evaluate((suggestion) => {
    const emit = (window as any).emitChat
    emit({ type: 'loaded', capabilities: { prediction: true } })
    emit({ type: 'working', turnId: 't1' })
    emit({ type: 'done', turnId: 't1', status: 'completed' })
    emit({ type: 'prediction', turnId: 't1', text: suggestion })
  }, suggestion)
  await expect(field).toHaveAttribute('placeholder', suggestion)
  expect((await read()).h).toBe(before.h)
  await expect(field).toHaveValue('')
  await field.press('Tab')
  await expect(field).toHaveValue(suggestion)
  await expect.poll(async () => (await read()).h).toBeGreaterThan(before.h)
  await field.press('Meta+z')
  await expect(field).toHaveValue('')
  expect((await read()).h).toBe(before.h)
})

test('new project inherits the last successful chat including full, mode, effort and fast; existing chat is untouched', async ({
  page,
}) => {
  await login(page)
  await newDraft(page)
  await startChat(page)
  const current = (name: string) => page.locator('.pane.active .thread-main .' + name + '-button')
  const access = current('permission'),
    mode = current('mode')
  await mode.click()
  await page.getByRole('button', { name: /^Plan/ }).click()
  await expect(mode).toHaveText('Plan')
  await access.click()
  await page.getByRole('button', { name: /^完全访问权限/ }).click()
  await expect(page.getByRole('alertdialog')).toContainText('跨工作区')
  await page.getByRole('button', { name: '启用完全访问', exact: true }).click()
  await expect(access).toHaveText('完全访问')
  await model(page).click()
  await page.getByRole('button', { name: '快速模式' }).click()
  await page.locator('.effort-slider input').press('ArrowRight')
  await page.keyboard.press('Escape')
  await expect(model(page)).toContainText('Astra高')
  const project = page.getByRole('button', { name: 'PaneTide设计', exact: true })
  await project.hover()
  await page.getByLabel('新建对话 PaneTide设计', { exact: true }).click()
  await expect(access).toHaveText('完全访问')
  await expect(mode).toHaveText('Plan')
  await expect(model(page)).toContainText('Astra高')
  await expect(model(page).getByLabel('Fast')).toBeVisible()
  await composer(page).fill('项目中的独立草稿')
  await shot(page, 'inherited')
  await page.evaluate(() => (window as any).panetideFlush())
  await page.reload()
  await expect(composer(page)).toHaveValue('项目中的独立草稿')
  await expect(access).toHaveText('完全访问')
  await expect(mode).toHaveText('Plan')
  await expect(model(page).getByLabel('Fast')).toBeVisible()
  await page.evaluate(() => {
    ;(window as any).onInput = (m: any, emit: any) => {
      if (m.op !== 'send') return
      emit({ type: 'accepted', requestId: m.requestId })
      emit({ type: 'done', status: 'completed' })
      return true
    }
  })
  await composer(page).press('Enter')
  await expect
    .poll(() => page.evaluate(() => (window as any).inputs?.find((m: any) => m.op === 'send')))
    .toMatchObject({
      model: 'gpt-6.3-astra',
      access: 'full',
      mode: 'plan',
      effort: 'high',
      tier: 'priority',
    })
  await expect(access).toHaveText('完全访问')
  const projectChat = await page.locator('.pane.active').getAttribute('data-id')
  await access.click()
  await page.getByRole('button', { name: /^只读/ }).click()
  await expect(access).toHaveText('只读')
  await newDraft(page)
  await expect(access).toHaveText('只读')
  await expect(mode).toHaveText('Plan')
  await expect(model(page)).toContainText('Astra高')
  await page.keyboard.press('Escape')
  // Reattach to an existing thread with its own settings. It must not be
  // reconfigured with defaults from the newer draft.
  const sent = await page.evaluate(() => (window as any).inputs.length)
  await page.getByRole('button', { name: '返回首页', exact: true }).click()
  await page
    .locator('[data-chat="' + projectChat + '"]')
    .first()
    .click()
  await expect(page.locator('.pane.active')).toHaveAttribute('data-id', projectChat!)
  await expect(composer(page)).toBeEnabled()
  await page.evaluate(() =>
    (window as any).emitChat({
      type: 'loaded',
      capabilities: {},
      config: {
        model: 'test-next',
        effort: 'low',
        access: 'workspace',
        profiles: ['workspace', 'read'],
        mode: 'default',
        modes: [{ value: 'default', label: 'Default' }],
      },
    }),
  )
  await expect(access).toHaveText('请求批准')
  await expect(mode).toHaveText('Default')
  await expect(model(page)).toContainText('Test Next')
  expect(
    await page.evaluate(
      (from) =>
        (window as any).inputs
          .slice(from)
          .filter((x: any) => ['permission', 'configure', 'send'].includes(x.op)),
      sent,
    ),
  ).toEqual([])
  await newDraft(page)
  await expect(mode).toHaveText('Plan')
  await expect(model(page)).toContainText('Astra高')
})
test('first live model refuses images without upload or prompt when the preview was unavailable', async ({
  page,
}) => {
  await page.addInitScript(
    () =>
      Object.assign(window, {
        noPreview: true,
        testModels: [
          {
            id: 'text-only',
            name: 'Text',
            efforts: ['medium'],
            defaultEffort: 'medium',
            images: false,
            speeds: [],
          },
          {
            id: 'with-image',
            name: 'Images',
            efforts: ['medium'],
            defaultEffort: 'medium',
            images: true,
            speeds: [],
          },
        ],
      }) && true,
  )
  await login(page)
  await newDraft(page)
  await composer(page).fill('看这张图片')
  await page.locator('.new-chat input[type=file]').setInputFiles('src-tauri/icons/icon.png')
  await composer(page).press('Enter')
  await expect(page.locator('.thread-state')).toContainText('当前模型不支持图片')
  await expect(composer(page)).toHaveValue('看这张图片')
  await expect(page.getByLabel('移除 icon.png')).toBeVisible()
  await expect(model(page)).toContainText('Text')
  await composer(page).press('Enter')
  expect(
    await page.evaluate(() => [
      (window as any).attachments.length,
      (window as any).inputs.some((m: any) => m.op === 'send'),
    ]),
  ).toEqual([0, false])
})

test('opening the picker from a focused editor outlines only the active control', async ({ page }) => {
  await login(page)
  await newDraft(page)
  await composer(page).focus()
  await model(page).evaluate((el: HTMLButtonElement) => el.click())
  const anchor = page.locator('.model-anchor')
  await expect(anchor).toBeFocused()
  await expect(anchor).toHaveCSS('outline-style', 'none')
  await page.keyboard.press('Tab')
  await expect(anchor.locator('button:focus-visible')).toHaveCount(1)
  await page.keyboard.press('Escape')
  await expect(anchor).toHaveCount(0)
  await expect(composer(page)).toBeFocused()
})

test('effort hover, drag, release and wheel have separate feedback and commit boundaries', async ({
  page,
}) => {
  await login(page)
  await newDraft(page)
  await model(page).click()
  const surface = page.locator('.model-flyout')
  const slider = surface.locator('.effort-slider')
  const handle = slider.locator('.effort-handle')
  const ticks = slider.locator('i')
  const input = slider.getByRole('slider')
  const point = async (i: number) => {
    const b = (await ticks.nth(i).boundingBox())!
    return { x: b.x + b.width / 2, y: b.y + b.height / 2 }
  }
  const snap = async (name: string) => {
    if (!process.env.PT_REVIEW || test.info().project.name !== 'mac-webkit') return
    await page.waitForTimeout(190)
    const b = (await surface.boundingBox())!
    await page.screenshot({
      path: process.env.PT_REVIEW + '/effort-' + name + '.png',
      clip: { x: b.x - 14, y: b.y - 12, width: b.width + 104, height: b.height + 65 },
    })
  }
  await expect(surface.locator('.model-name')).toHaveCSS('height', '40px')
  await expect(ticks).toHaveCount(6)
  await snap('idle')
  await surface.locator('.model-strength').hover()
  await expect(surface.locator('.model-name')).not.toHaveCSS('background-color', 'rgba(0, 0, 0, 0)')
  await snap('header')
  await surface.locator('.model-strength').click()
  await expect(page.locator('.model-options')).toBeVisible()
  await item(page, 'GPT-6.3 Astra').click()
  await expect(input).toHaveValue('1')
  await page.waitForTimeout(210)
  const current = await point(1),
    target = await point(3)
  await page.mouse.move(target.x + 6, target.y)
  await expect.poll(async () => Math.round((await ticks.nth(3).boundingBox())!.width)).toBe(8)
  await expect(input).toHaveValue('1')
  await expect(surface.locator('.model-strength')).toHaveText('中')
  await snap('tick')
  await page.mouse.move(current.x, current.y)
  await expect.poll(async () => Math.round((await handle.boundingBox())!.width)).toBe(32)
  await expect(slider.locator('i[data-hovered]')).toHaveCount(0)
  await snap('thumb')
  await page.mouse.down()
  await page.mouse.move(target.x + 8, target.y + 5, { steps: 7 })
  await expect(input).toHaveValue('3')
  const drag = (await handle.boundingBox())!
  expect(Math.abs(drag.x + drag.width / 2 - target.x - 8)).toBeLessThan(1.5)
  await expect(model(page).locator('em')).toHaveText('中')
  await snap('drag')
  await page.mouse.up()
  await expect(model(page).locator('em')).toHaveText('极高')
  await page.mouse.move(12, 444)
  await expect.poll(async () => Math.round((await handle.boundingBox())!.width)).toBe(28)
  await snap('release')
  for (const i of [0, 5, 3]) {
    const tick = await point(i)
    await page.mouse.click(tick.x, tick.y)
    await expect(input).toHaveValue(String(i))
    await page.waitForTimeout(180)
    const b = (await handle.boundingBox())!
    const fill = (await slider.locator('.effort-track>div').boundingBox())!
    expect(Math.abs(b.x + b.width / 2 - tick.x)).toBeLessThan(1)
    expect(Math.abs(fill.x + fill.width - tick.x)).toBeLessThan(1)
  }
  await input.evaluate((el) => {
    for (const deltaY of [-15, -15])
      el.dispatchEvent(new WheelEvent('wheel', { deltaY, bubbles: true, cancelable: true }))
  })
  await expect(input).toHaveValue('4')
  await input.press('Home')
  await expect(input).toHaveValue('0')
  await input.press('End')
  await expect(input).toHaveValue('5')
  await input.press('ArrowLeft')
  await expect(input).toHaveValue('4')
  await page.mouse.move(current.x, current.y)
  await page.mouse.down()
  await expect(input).toHaveValue('1')
  await input.dispatchEvent('pointercancel')
  await page.mouse.up()
  await expect(input).toHaveValue('4')
  await expect(model(page).locator('em')).toHaveText(
    await surface.locator('.model-strength').innerText(),
  )
})

test('composer settings display immediately during delayed ACP replies and reject stale choices', async ({
  page,
}) => {
  await login(page)
  await newDraft(page)
  await startChat(page)
  await page.evaluate(() => {
    const w = window as any
    const fields = [
      {
        field: 'permission',
        key: 'p',
        value: 'default',
        choices: [
          { value: 'default', label: 'Default', description: 'Prompts for approval' },
          { value: 'acceptEdits', label: 'Accept Edits', description: 'Auto-approves edit tools' },
        ],
      },
      {
        field: 'model',
        key: 'm',
        value: 'one',
        choices: [
          { value: 'one', label: 'One' },
          { value: 'two', label: 'Two' },
        ],
      },
      {
        field: 'effort',
        key: 'e',
        value: 'low',
        choices: ['low', 'medium', 'high'].map((value) => ({ value, label: value })),
      },
    ]
    w.emitChat({ type: 'loaded', capabilities: {} })
    w.emitChat({ type: 'controls', fields })
    w.changes = []
    w.onInput = (cmd: any, emit: any) => {
      if (cmd.op !== 'configure') return
      w.changes.push(cmd.value)
      emit({ type: 'controls', saving: true, fields })
      w.reply = (fail = false) => {
        if (fail) {
          emit({ type: 'notice', op: 'configure', message: '修改失败' })
          return
        }
        fields.find((f) => f.key === cmd.field)!.value = cmd.value
        emit({ type: 'controls', saving: false, fields })
      }
      return true
    }
  })
  const ack = async (fail = false) => page.evaluate((f) => (window as any).reply(f), fail)
  const trigger = model(page)
  await trigger.click()
  const slider = page.locator('.effort-slider input')
  await slider.press('ArrowRight')
  await expect(trigger).toContainText('中')
  await slider.press('ArrowRight')
  await expect(trigger).toContainText('高')
  expect(await page.evaluate(() => (window as any).changes)).toEqual(['medium'])
  await ack()
  await expect.poll(() => page.evaluate(() => (window as any).changes)).toEqual(['medium', 'high'])
  await expect(trigger).toContainText('高')
  await ack()
  await page.locator('.model-name').click()
  await item(page, 'Two').click()
  await expect(trigger).toContainText('Two')
  await expect.poll(() => page.evaluate(() => (window as any).changes.at(-1))).toBe('two')
  await ack(true)
  await expect(trigger).toContainText('One')
  await page.keyboard.press('Escape')
  const permission = page.locator('.thread-main .permission-button')
  await permission.click()
  await expect(page.locator('.pt-agent-options')).not.toContainText('Auto-approves')
  await page.locator('.pt-agent-options button').filter({ hasText: '自动接受编辑' }).click()
  await expect(permission).toContainText('自动接受编辑')
  await expect.poll(() => page.evaluate(() => (window as any).changes.at(-1))).toBe('acceptEdits')
  await ack(true)
  await expect(permission).toContainText('默认权限')
})

test('button labels resist drag selection and modifiers do not draw a pointer focus ring', async ({
  page,
}) => {
  await login(page)
  await newDraft(page)
  const trigger = model(page)
  await trigger.hover()
  await page.mouse.down()
  await page.mouse.up()
  await page.keyboard.press('Escape')
  await trigger.focus()
  const box = await trigger.boundingBox()
  await page.keyboard.down('Shift')
  await expect(trigger).toHaveCSS('outline-style', 'none')
  expect(await trigger.boundingBox()).toEqual(box)
  await page.keyboard.up('Shift')
  await trigger.click()
  await expect(page.locator('.model-flyout')).toBeVisible()
  const exposed = await page.evaluate(() =>
    Array.from(
      document.querySelectorAll('button,button *,[role="menuitem"],[role="option"],[role="switch"]'),
    )
      .filter(
        (e) =>
          e.textContent?.trim() &&
          e.getClientRects().length &&
          getComputedStyle(e).userSelect !== 'none',
      )
      .map((e) => e.className),
  )
  expect(exposed).toEqual([])
  await expect(page.locator('.model-anchor')).toBeFocused()
  await page.keyboard.press('Tab')
  await expect(page.locator('.model-anchor button:focus-visible')).toHaveCount(1)
  await expect(page.locator('html')).not.toHaveAttribute('data-pointer-focus', 'true')
  await page.keyboard.press('Escape')
  await composer(page).fill('保持输入框选择')
  await composer(page).selectText()
  expect(
    await composer(page).evaluate((el: HTMLTextAreaElement) => el.selectionEnd - el.selectionStart),
  ).toBe(7)
})

test('pressing between effort stops never jumps a second time on release', async ({ page }) => {
  await login(page)
  await newDraft(page)
  await model(page).click()
  const root = page.locator('.effort-slider')
  const a = (await root.locator('i').nth(2).boundingBox())!
  const b = (await root.locator('i').nth(3).boundingBox())!
  const pos = async () => {
    const el = (await root.locator('.effort-handle').boundingBox())!
    return el.x + el.width / 2
  }
  const center = a.x + a.width / 2
  await page.mouse.move(center + (b.x - a.x) * 0.39, a.y + 2)
  await page.mouse.down()
  await expect.poll(async () => Math.abs((await pos()) - center)).toBeLessThan(1)
  await page.mouse.up()
  await page.waitForTimeout(190)
  expect(Math.abs((await pos()) - center)).toBeLessThan(1)
  // A rail press stays a discrete choice. Moving the pointer after the
  // animated thumb arrives must not silently turn it into another drag.
  await page.mouse.move(b.x + b.width / 2, b.y + b.height / 2)
  await page.mouse.down()
  await expect(root.getByRole('slider')).toHaveValue('3')
  await page.mouse.move(center, a.y + 2)
  await page.mouse.up()
  await expect(model(page).locator('em')).toHaveText('极高')
  await root.getByRole('slider').press('ArrowLeft')
  await expect.poll(async () => Math.abs((await pos()) - center)).toBeLessThan(1)
  const last = (await root.locator('i').last().boundingBox())!
  const y = a.y + 2
  await page.mouse.move(center, y)
  await page.mouse.down()
  await page.mouse.move(last.x + 88, y)
  await expect(root).toHaveAttribute('data-pulling', 'true')
  await page.mouse.move(last.x + 40, y)
  await expect(root).not.toHaveAttribute('data-pulling')
  await page.mouse.move(last.x + 88, y)
  const orbit = page.locator('.persistent')
  const display = page.locator('.model-strength')
  const committed = model(page).locator('em')
  await expect(orbit).toHaveAttribute('data-holding', 'true')
  await expect(root.locator('.effort-join path')).toBeVisible()
  const contour = (await root.locator('.effort-join path').boundingBox())!
  const viewport = (await root.locator('.effort-join').boundingBox())!
  expect(contour.x - viewport.x).toBeGreaterThan(2)
  expect(contour.width).toBeGreaterThan(49)
  expect(contour.x + contour.width).toBeLessThan(viewport.x + viewport.width - 2)
  await expect(orbit).toHaveCSS('box-shadow', 'none')
  await expect(display).toHaveText('Persistent')
  await expect(committed).toHaveText('高')
  await expect(root.locator('.effort-handle,.effort-join')).toHaveCount(0)
  await page.mouse.up()
  await expect(orbit).toHaveAttribute('aria-pressed', 'true')
  await expect(committed).toHaveText('Persistent')
  await expect(root.getByRole('slider')).toHaveAttribute('aria-valuetext', 'Persistent')
  await orbit.click()
  await expect(committed).toHaveText('高')
  await orbit.click()
  const knob = (await orbit.boundingBox())!
  const start = knob.x + knob.width / 2
  await page.mouse.move(start, y)
  await page.mouse.down()
  await page.mouse.move(start - 7, y)
  await page.mouse.up()
  await expect(committed).toHaveText('Persistent')
  await page.mouse.move(start, y)
  await page.mouse.down()
  await page.mouse.move(start - 16, y)
  await expect(orbit).toHaveAttribute('aria-pressed', 'false')
  await expect(committed).toHaveText('Persistent')
  await page.mouse.move(center, y)
  await expect(display).toHaveText('高')
  await page.mouse.up()
  await expect(committed).toHaveText('高')
  await orbit.click()
  await expect(committed).toHaveText('Persistent')
  await orbit.dispatchEvent('wheel', { deltaY: 30, bubbles: true, cancelable: true })
  await expect(root.getByRole('slider')).toHaveValue('5')
  await root.dispatchEvent('wheel', { deltaY: -30, bubbles: true, cancelable: true })
  await expect(root.getByRole('slider')).toHaveValue('5')
  await expect(orbit).toHaveAttribute('aria-pressed', 'false')
})
