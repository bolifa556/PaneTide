import { test, expect, type Page } from '@playwright/test'
import { leaveSettings, mockIpc, startChat } from './ipc'
async function open(page: Page) {
  await mockIpc(page)
  await page.goto('/')
  await page.locator('.welcome-add').click()
  await page.locator('.quick-host:enabled').first().click()
  await leaveSettings(page)
  await page.locator('.choose-agent').click()
  await page.locator('.agent-options [role=group] [role=menuitem]').last().click()
  await startChat(page)
}
async function shot(page: Page, name: string, depth = 212) {
  if (!process.env.PT_REVIEW || test.info().project.name !== 'mac-webkit') return
  const box = (await page.locator('.thread-main .thread-editor').boundingBox())!
  await page.waitForTimeout(200)
  await page.screenshot({
    path: process.env.PT_REVIEW + '/' + name + '.png',
    clip: { x: box.x - 16, y: box.y - depth, width: box.width + 32, height: box.height + depth + 14 },
  })
}
test('independent policy, mode, five appearances and narrow panes', async ({ page }) => {
  await open(page)
  const bar = page.locator('.thread-main .pt-toolbar')
  const access = bar.locator('.permission-button'),
    mode = bar.locator('.mode-button')
  await mode.click()
  await page.locator('.pt-agent-options button').filter({ hasText: 'Plan' }).click()
  await expect(mode).toHaveText('Plan')
  await expect(access).toHaveText('只读')
  const menu = page.locator('.pt-agent-options')
  for (const [id, theme] of ['浅色', '晨雾', '星云', '潮汐', '深色'].entries()) {
    await page.getByText('外观设置', { exact: true }).first().click()
    await page.getByText(theme, { exact: true }).click()
    await page.keyboard.press('Escape')
    await access.click()
    await expect(menu.locator('button')).toHaveCount(4)
    await expect(menu.locator('button').first()).toContainText('只读')
    await expect(menu).not.toContainText('ChatGPT')
    await expect(menu.locator('[aria-pressed=true]')).toHaveCount(1)
    await page.mouse.move(140, 140)
    await shot(page, 'access-' + id, 265)
    if (id === 0) {
      await menu.getByRole('button', { name: /^帮我批准/ }).click()
      await expect(access).toHaveText('帮我批准')
    } else await page.keyboard.press('Escape')
    await expect(mode).toHaveText('Plan')
  }
  await access.click()
  const full = menu.getByRole('button', { name: /^完全访问权限/ })
  await full.click()
  await expect(menu.getByRole('alertdialog')).toBeVisible()
  await expect(menu.getByRole('alertdialog')).toContainText('跨工作区')
  const sheet = (await menu.boundingBox())!
  const editor = (await page.locator('.thread-main .thread-editor').boundingBox())!
  expect(sheet.y + sheet.height).toBeLessThan(editor.y)
  await shot(page, 'full-access', 236)
  await page.keyboard.press('Escape')
  await expect(access).toHaveText('帮我批准')
  await access.click()
  await full.click()
  await menu.getByText('启用完全访问', { exact: true }).click()
  await expect(access).toHaveText('完全访问')
  await access.click()
  await expect(menu.locator('button').first()).toContainText('只读')
  await expect(full).toHaveAttribute('aria-pressed', 'true')
  await page.mouse.move(140, 140)
  await shot(page, 'after-full', 265)
  await menu.locator('button').first().click()
  await expect(access).toHaveText('只读')
  await mode.click()
  await shot(page, 'mode')
  await page.keyboard.press('Escape')
  for (const width of [540, 440, 385, 320, 257, 220]) {
    await bar.evaluate((e, w) => (e.parentElement!.style.width = w + 'px'), width)
    await expect.poll(() => bar.evaluate((e) => e.scrollWidth - e.clientWidth)).toBeLessThan(2)
    if (width === 320) await shot(page, 'compact', 20)
  }
})
test('pending setting cannot send or overwrite a rejected choice', async ({ page }) => {
  await open(page)
  await page.evaluate(() => {
    ;(window as any).onInput = (m: any) => m.op === 'configure'
  })
  const input = page.locator('.thread-main textarea')
  await input.fill('继续')
  const mode = page.locator('.mode-button')
  await mode.click()
  await page.locator('.pt-agent-options button').filter({ hasText: 'Plan' }).click()
  await expect(mode).toBeEnabled()
  await expect(mode).toHaveText('Plan')
  await input.press('Enter')
  await expect(page.locator('.pt-letter[data-state=queued]')).toContainText('继续')
  expect(
    await page.evaluate(() => (window as any).inputs.filter((m: any) => m.op === 'send')),
  ).toHaveLength(0)
  await page.evaluate(() =>
    (window as any).emitChat({ type: 'notice', op: 'configure', message: '模式不可用' }),
  )
  await expect(mode).toBeEnabled()
  await expect(mode).toHaveText('Default')
  await expect(page.locator('.pt-letter[data-state=paused]')).toContainText('继续')
  expect(
    await page.evaluate(() => (window as any).inputs.filter((m: any) => m.op === 'send')),
  ).toHaveLength(0)
})
test('an immediately submitted message waits for the selected mode and is sent once', async ({
  page,
}) => {
  await open(page)
  await page.evaluate(() => {
    ;(window as any).onInput = (m: any) => m.op === 'configure'
  })
  await page.locator('.mode-button').click()
  await page.locator('.pt-agent-options button').filter({ hasText: 'Plan' }).click()
  const input = page.locator('.thread-main textarea')
  await input.fill('确认后再执行')
  await input.press('Enter')
  const sent = () =>
    page.evaluate(() =>
      (window as any).inputs.filter((m: any) => m.op === 'send').map((m: any) => m.text),
    )
  await expect(page.locator('.pt-letter[data-state=queued]')).toContainText('确认后再执行')
  expect(await sent()).toEqual([])
  await page.evaluate(() =>
    (window as any).emitChat({ type: 'permission', mode: 'plan', confirmed: true }),
  )
  await expect.poll(sent).toEqual(['确认后再执行'])
  await expect(page.locator('.pt-letter')).toHaveCount(0)
})
test('add menu anchors to editor, groups skills and submits scoped context', async ({ page }) => {
  await page.addInitScript(() => {
    ;(window as any).directFolders = true
  })
  await open(page)
  await page.getByText('外观设置', { exact: true }).first().click()
  await page.getByText('浅色', { exact: true }).click()
  await page.keyboard.press('Escape')
  await page.evaluate(() => {
    const w = window as any
    const skills = [
      {
        name: 'write',
        label: '写作',
        pluginId: 'docs@local',
        plugin: 'Documents',
        color: '#4279dc',
        pluginDescription: '创建和编辑文档',
      },
      {
        name: 'export',
        label: '导出',
        pluginId: 'docs@local',
        plugin: 'Documents',
        color: '#4279dc',
        pluginDescription: '创建和编辑文档',
      },
      {
        name: 'pdf',
        label: 'PDF',
        description: '阅读和处理 PDF 文件',
        pluginId: 'pdf@local',
        plugin: 'PDF',
        color: '#ed6570',
      },
      { name: 'review', label: '审查', description: '检查代码变更' },
    ]
    w.onInput = (m: any, emit: any) => {
      if (m.op === 'skills') {
        emit({ type: 'commands', skills, commands: skills.map((s) => s.name) })
        return true
      }
    }
  })
  const add = page.getByLabel('添加附件'),
    menu = page.locator('.pt-add-menu')
  await add.click()
  await expect(menu.getByText('Documents')).toBeVisible()
  const editor = page.locator('.thread-main .thread-editor')
  const bounds = (await editor.boundingBox())!,
    popup = (await menu.boundingBox())!
  expect(Math.abs(bounds.width - popup.width)).toBeLessThan(2)
  expect(bounds.y - popup.height - popup.y).toBeCloseTo(5, 0)
  await menu.getByText('绘图').hover()
  await shot(page, 'add-menu', 367)
  await menu.getByText('Documents').click()
  await menu.getByText('导出').click()
  await expect(page.getByLabel('移除 导出')).toBeVisible()
  const input = editor.locator('textarea')
  await input.fill('/review')
  await input.press('Enter')
  await expect(page.getByLabel('移除 审查')).toBeVisible()
  await page.getByLabel('移除 审查').click()
  expect(
    await page.evaluate(() => (window as any).inputs.filter((m: any) => m.op === 'skills').length),
  ).toBe(1)
  await add.click()
  await expect(menu).not.toContainText(/文件和图片|⌘U|Ctrl\+U/)
  await menu.getByText('引用文件').click()
  const dialog = page.locator('.folder-picker')
  await dialog.getByText('Documents', { exact: true }).first().click()
  await dialog.getByRole('button', { name: '选择', exact: true }).click()
  await expect(page.getByLabel('移除 Documents')).toBeVisible()
  await input.fill('请导出一份文档')
  await shot(page, 'context-chips', 34)
  await input.press('Enter')
  await expect
    .poll(() => page.evaluate(() => (window as any).inputs.find((m: any) => m.op === 'send')))
    .toMatchObject({
      text: expect.stringMatching(/^请导出一份文档\npt @server:\S+ · "\/home\/dev\/Documents"$/),
      skills: [{ name: 'export', pluginId: 'docs@local' }],
    })
  await expect(page.locator('.pt-refs')).toHaveCount(0)
})
test('drawing exports an ordinary previewable attachment and goal is independent', async ({ page }) => {
  await open(page)
  const add = page.getByLabel('添加附件'),
    menu = page.locator('.pt-add-menu')
  await add.click()
  await menu.getByText('绘图').click()
  const board = page.locator('.pt-sketch canvas')
  await expect(board).toBeVisible()
  const b = (await board.boundingBox())!
  const stroke = async (points: number[][]) => {
    for (let i = 0; i < points.length; i++) {
      const [x, y] = points[i]
      await page.mouse.move(b.x + x * b.width, b.y + y * b.height, { steps: i ? 6 : 1 })
      if (!i) await page.mouse.down()
    }
    await page.mouse.up()
  }
  await stroke([
    [0.17, 0.34],
    [0.39, 0.34],
    [0.39, 0.56],
    [0.17, 0.56],
    [0.17, 0.34],
  ])
  await page.getByLabel('蓝色', { exact: true }).click()
  await stroke([
    [0.44, 0.45],
    [0.73, 0.45],
    [0.66, 0.4],
    [0.73, 0.45],
    [0.66, 0.51],
  ])
  await page.getByLabel('撤销', { exact: true }).click()
  await page.getByLabel('重做', { exact: true }).click()
  if (process.env.PT_REVIEW && test.info().project.name === 'mac-webkit')
    await page.locator('.pt-sketch').screenshot({ path: process.env.PT_REVIEW + '/sketch.png' })
  await page.locator('.pt-sketch .primary').click()
  await expect(page.locator('.composer-file img')).toHaveAttribute('alt', '草图.png')
  await page.locator('.composer-file img').click()
  await expect(page.getByRole('dialog')).toBeVisible()
  await page.keyboard.press('Escape')
  await page.getByLabel('移除 草图.png').click()
  await page.locator('.thread-main textarea').fill('/goal')
  await page.locator('.pt-commands button').filter({ hasText: '/goal' }).click()
  await menu.locator('textarea').fill('整理本周报告')
  await menu.getByText('保存').click()
  await expect
    .poll(() => page.evaluate(() => (window as any).inputs.find((m: any) => m.op === 'goal')))
    .toMatchObject({ objective: '整理本周报告' })
  await expect(page.locator('.pt-directory')).toHaveCount(0)
})
test('image pressure: reclaims offscreen URLs and cancels slow transfers without breaking preview', async ({
  page,
}) => {
  await open(page)
  await page.evaluate(() => {
    const w = window as any
    const urls = new Set<string>()
    const make = URL.createObjectURL.bind(URL),
      free = URL.revokeObjectURL.bind(URL)
    URL.createObjectURL = (b) => {
      const u = make(b)
      urls.add(u)
      return u
    }
    URL.revokeObjectURL = (u) => {
      urls.delete(u)
      free(u)
    }
    w.picStats = { starts: 0, cancels: 0 }
    w.live = () => urls.size
    const png =
      'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII='
    w.onInput = (m: any, emit: any) => {
      if (m.op !== 'image') return
      if (m.cancel) {
        w.picStats.cancels++
        return true
      }
      w.picStats.starts++
      setTimeout(
        () => emit({ type: 'image', request: m.request, data: png, mime: 'image/png', done: true }),
        w.slow ? 1200 : 5,
      )
      return true
    }
    for (let i = 0; i < 80; i++) {
      const id = 'pic-' + i
      w.emitChat({
        type: 'item',
        kind: 'userMessage',
        id,
        turnId: 'turn' + i,
        text: '图片 ' + i,
        images: [{ id, name: id + '.png' }],
      })
    }
  })
  const list = page.locator('.thread-main .thread-log')
  const thumbs = list.locator('.pt-thumbnail')
  await expect(thumbs).toHaveCount(80)
  const scroll = async (k: number) =>
    list.evaluate((el, k) => {
      el.scrollTop = k * el.scrollHeight
    }, k)
  await scroll(1)
  await expect(thumbs.last().locator('canvas:not([hidden])')).toHaveCount(1)
  await page.evaluate(() => {
    ;(window as any).slow = true
  })
  await scroll(0.48)
  await page.waitForTimeout(250)
  await page.evaluate(() => {
    ;(window as any).slow = false
  })
  await scroll(0)
  await expect(thumbs.first().locator('canvas:not([hidden])')).toHaveCount(1)
  await expect(thumbs.last().locator('canvas:not([hidden])')).toHaveCount(0)
  await expect.poll(() => page.evaluate(() => (window as any).picStats.cancels)).toBeGreaterThan(0)
  for (let i = 0; i < 3; i++) {
    await scroll(1)
    await expect(thumbs.last().locator('canvas:not([hidden])')).toHaveCount(1)
    await scroll(0)
    await expect(thumbs.first().locator('canvas:not([hidden])')).toHaveCount(1)
  }
  await page.waitForTimeout(1000)
  await expect(list.getByText('原图不可用')).toHaveCount(0)
  const live = await page.evaluate(() => (window as any).live())
  const renders = await thumbs.locator('canvas:not([hidden])').count()
  expect(live).toBeLessThan(24)
  expect(live).toBe(0)
  expect(renders).toBeLessThan(24)
  await thumbs.first().click()
  await expect(page.locator('.image-viewer')).toContainText('pic-0.png')
  await page.keyboard.press('Escape')
  console.log(
    '80 images:',
    renders,
    'painted thumbnails;',
    await page.evaluate(() => (window as any).picStats),
  )
})
test('new draft keeps skill, validates first-post configuration and restores rejected context', async ({
  page,
}) => {
  await open(page)
  await page.locator('.thread-main').getByLabel('添加附件').click()
  await expect(page.locator('.pt-add-menu')).toContainText('Daily review')
  await page.keyboard.press('Escape')
  const calls = () => page.evaluate(() => (window as any).launchCalls?.length || 0)
  const before = await calls()
  await page.keyboard.press('Meta+n')
  const draft = page.locator('.new-chat')
  await draft.getByLabel('添加附件').click()
  await page.locator('.pt-add-menu').getByText('Daily review').click()
  const chip = page.getByRole('button', { name: '移除 Daily review' })
  await expect(chip).toBeVisible()
  const input = page.locator('.pane.active .thread-main textarea')
  await input.fill('本周改动')
  expect(await calls()).toBe(before)
  await page.evaluate(() => (window as any).panetideFlush())
  await page.reload()
  await expect(input).toHaveValue('本周改动')
  await expect(chip).toBeVisible()
  await draft.locator('.mode-button').click()
  await page.getByRole('button', { name: /^Plan/ }).click()
  await draft.locator('.permission-button').click()
  await page.getByRole('button', { name: /^帮我批准/ }).click()
  await page.evaluate(() => {
    ;(window as any).onInput = (m: any, emit: any) => {
      if (m.op === 'send') {
        emit({
          type: 'notice',
          op: 'send',
          requestId: m.requestId,
          invalidContext: true,
          message: '技能已变更，请重新选择',
        })
        return true
      }
    }
  })
  await input.press('Enter')
  await expect(page.locator('.new-chat')).toHaveCount(0)
  await expect(page.getByText('技能已变更，请重新选择')).toBeVisible()
  await expect(input).toHaveValue('本周改动')
  await expect(chip).toBeVisible()
  await chip.click()
  expect(
    await page.evaluate(() => (window as any).inputs.find((m: any) => m.op === 'send')),
  ).toMatchObject({ mode: 'plan', access: 'auto', skills: [{ name: 'daily-review' }] })
})
test('disabled image model and no capability groups stay absent', async ({ page }) => {
  await open(page)
  const bar = page.locator('.thread-main .pt-toolbar')
  await bar.locator('.model-trigger').click()
  await page.locator('.model-name').click()
  await page.locator('.model-options .model-option').last().click()
  await page.keyboard.press('Escape')
  await bar.getByLabel('添加附件').click()
  const menu = page.locator('.pt-add-menu')
  await expect(menu).toContainText('Daily review')
  await expect(menu.getByText('绘图')).toHaveCount(0)
  await expect(menu.getByText('插件')).toHaveCount(0)
  await page.keyboard.press('Escape')
  await page.evaluate(() => {
    const w = window as any
    w.emitChat({ type: 'commands', commands: [], skills: [] })
    w.emitChat({ type: 'loaded', capabilities: {} })
  })
  await bar.getByLabel('添加附件').click()
  await expect(menu.getByRole('button')).toHaveCount(1)
  await expect(menu).toContainText('引用文件')
})

test('side draft borrows skill metadata only and live changes stay on that tab', async ({ page }) => {
  await open(page)
  await page.getByLabel('对话面板', { exact: true }).click()
  await page.getByRole('button', { name: '新建侧边聊天' }).click()
  const side = page.locator('.thread-companion:visible'),
    main = page.locator('.thread-main')
  await side.getByLabel('添加附件').click()
  const menu = page.locator('.pt-add-menu')
  await expect(menu.getByText('Daily review')).toBeVisible()
  await expect(menu.getByText('目标')).toHaveCount(0)
  const a = (await side.locator('.thread-editor').boundingBox())!,
    b = (await menu.boundingBox())!
  expect(Math.abs(b.x - a.x)).toBeLessThan(1)
  expect(Math.abs(b.width - a.width)).toBeLessThan(1)
  await menu.getByText('Daily review').click()
  await expect(main.getByLabel('移除 Daily review')).toHaveCount(0)
  await side.locator('textarea').fill('只在侧聊里')
  await side.locator('textarea').press('Enter')
  await expect(side.locator('article')).toBeVisible()
  await side.locator('.mode-button').click()
  await page.getByRole('button', { name: /^Plan/ }).click()
  await expect(side.locator('.mode-button')).toHaveText('Plan')
  await expect(main.locator('.mode-button')).toHaveText('Default')
  await side.locator('.permission-button').click()
  await page.getByRole('button', { name: /^帮我批准/ }).click()
  await expect(side.locator('.permission-button')).toHaveText('帮我批准')
  await expect(main.locator('.permission-button')).toHaveText('只读')
  const calls = await page.evaluate(() => (window as any).inputs)
  expect(calls.find((m: any) => m.fresh)).toMatchObject({ skills: [{ name: 'daily-review' }] })
  expect(calls.find((m: any) => m.op === 'configure')).toMatchObject({
    target: 's1',
    side: true,
    field: 'mode',
    value: 'plan',
  })
  if (process.env.PT_REVIEW && test.info().project.name === 'mac-webkit') {
    await page.mouse.move(130, 140)
    await page.waitForTimeout(220)
    await page.locator('.thread-view').screenshot({ path: process.env.PT_REVIEW + '/side-settings.png' })
  }
})
test('upper split constrains a long menu, scrolling and escape leave the draft in place', async ({
  page,
}) => {
  await open(page)
  const input = page.locator('.thread-main textarea')
  await input.fill('保留的输入')
  await page.evaluate(() => {
    const w = window as any
    const skills = Array.from({ length: 55 }, (_, i) => ({
      label: '项目技能 ' + i,
      name: 'skill' + i,
      description: '项目内的工具',
    }))
    w.emitChat({ type: 'commands', skills, commands: skills.map((s) => s.name) })
    const container = document.querySelector<HTMLElement>('.thread-view')!
    Object.assign(container.style, {
      position: 'fixed',
      left: '300px',
      top: '45px',
      width: '342px',
      height: '341px',
    })
  })
  await page.getByLabel('添加附件').click()
  const menu = page.locator('.pt-add-menu')
  await expect(menu).toBeVisible()
  await expect(menu).toHaveAttribute('data-side', 'top')
  const rect = (await menu.boundingBox())!
  expect(rect.y).toBeGreaterThanOrEqual(44)
  expect(rect.y + rect.height).toBeLessThanOrEqual((await input.boundingBox())!.y)
  expect(await menu.evaluate((e) => e.scrollHeight > e.clientHeight)).toBeTruthy()
  await menu.locator('button').last().scrollIntoViewIfNeeded()
  await expect(menu.getByText('项目技能 54', { exact: true })).toBeInViewport()
  await page.keyboard.press('Escape')
  await expect(menu).toHaveCount(0)
  await expect(input).toHaveValue('保留的输入')
  await expect(input).toBeFocused()
})
test('ACP duplicates, speed and policy use distinct native keys; unsupported controls disappear', async ({
  page,
}) => {
  await open(page)
  const bar = page.locator('.thread-main .pt-toolbar')
  await page.evaluate(() => {
    const w = window as any
    const fields = [
      {
        field: 'mode',
        key: 'option:native-mode',
        value: 'edit',
        choices: [
          { value: 'edit', label: 'Edit' },
          { value: 'plan', label: 'Plan' },
        ],
      },
      {
        field: 'permission',
        key: 'option:policy',
        value: 'ask',
        choices: [
          { value: 'ask', label: 'Ask' },
          { value: 'full', label: 'Full access', danger: true },
        ],
      },
      {
        field: 'model',
        key: 'option:model',
        value: 'medium',
        choices: [{ value: 'medium', label: 'Medium' }],
      },
      {
        field: 'speed',
        key: 'option:quick',
        title: '快速模式',
        value: 'false',
        toggle: true,
        choices: [
          { value: 'false', label: '关闭' },
          { value: 'true', label: '开启' },
        ],
      },
      ...['窗口', '输出'].map((title, i) => ({
        field: 'model_config',
        key: 'option:config' + i,
        title,
        value: 'short',
        choices: [
          { value: 'short', label: '短' },
          { value: 'long', label: '长' },
        ],
      })),
    ]
    w.emitChat({ type: 'loaded', capabilities: { images: false } })
    w.emitChat({ type: 'controls', fields })
    w.onInput = (m: any, emit: any) => {
      if (m.op !== 'configure') return
      const current = fields.find((f) => f.key === m.field)
      if (current) current.value = m.value
      emit({ type: 'controls', fields })
      return true
    }
  })
  const mode = bar.locator('.mode-button'),
    policy = bar.locator('.permission-button'),
    options = page.locator('.model-flyout')
  await expect(mode).toHaveText('Edit')
  await expect(policy).toHaveText('请求批准')
  await bar.locator('.model-trigger').click()
  await expect(options.getByLabel('快速模式')).toBeVisible()
  await options.getByText('输出', { exact: true }).locator('..').getByText('长', { exact: true }).click()
  await expect
    .poll(() => page.evaluate(() => (window as any).inputs.at(-1).field))
    .toBe('option:config1')
  await options.getByLabel('快速模式').click()
  await expect(options.getByLabel('快速模式')).toHaveAttribute('aria-pressed', 'true')
  await expect(bar.locator('.lucide-zap')).toHaveCount(1)
  await expect(mode).toHaveText('Edit')
  await expect(policy).toHaveText('请求批准')
  await page.evaluate(() => (window as any).emitChat({ type: 'controls', fields: [] }))
  await expect(bar.locator('.mode-button,.permission-button,.model-trigger')).toHaveCount(3)
  await page.evaluate(() =>
    (window as any).emitChat({ type: 'controls', fields: [], authoritative: true }),
  )
  await expect(bar.locator('.mode-button,.permission-button,.model-trigger')).toHaveCount(0)
  await bar.locator('.pt-add-trigger').click()
  await expect(page.locator('.pt-add-menu button')).toHaveText(['引用文件'])
})
test('an ACP effort without a model list uses the same slider and sends only its native field', async ({
  page,
}) => {
  await open(page)
  await page.evaluate(() => {
    const w = window as any
    const effort = {
      field: 'effort',
      key: 'option:reasoningEffort',
      value: 'medium',
      choices: ['high', 'persistent', 'low', 'medium'].map((value) => ({ value, label: value })),
    }
    w.emitChat({ type: 'loaded', capabilities: {} })
    w.stage = (fields: any[]) => w.emitChat({ type: 'controls', fields, authoritative: true })
    w.sent = []
    w.onInput = (m: any) => {
      if (m.op !== 'configure') return
      w.sent.push([m.field, m.value])
      effort.value = m.value
      w.stage([effort])
      return true
    }
    w.stage([effort])
  })
  const button = page.locator('.thread-main .pt-toolbar .model-trigger')
  await expect(button).toHaveCount(1)
  await expect(button).toHaveText('思考强度中')
  await button.click()
  const panel = page.locator('.model-flyout')
  const slider = page.getByRole('slider', { name: '思考强度' })
  await expect(slider).toHaveValue('1')
  await expect(page.locator('.pt-agent-options,.model-options,.tier,.catalog-loader')).toHaveCount(0)
  await expect(panel.locator('.model-name')).toBeDisabled()
  await slider.press('Home')
  await expect(button).toContainText('低')
  await panel.getByRole('button', { name: '持续工作模式' }).click()
  await expect(slider).toHaveAttribute('aria-valuetext', 'Persistent')
  await expect(panel.locator('canvas')).toHaveCount(1)
  await expect(panel.locator('.effort-handle')).toHaveCount(0)
  await shot(page, 'effort-only')
  await panel.getByRole('button', { name: '持续工作模式' }).click()
  await expect(button).toContainText('低')
  await expect
    .poll(() => page.evaluate(() => (window as any).sent))
    .toEqual(['low', 'persistent', 'low'].map((value) => ['option:reasoningEffort', value]))
  await page.evaluate(() =>
    (window as any).stage([
      {
        field: 'other',
        key: 'option:style',
        title: '输出',
        value: 'one',
        choices: [
          { value: 'one', label: '简洁' },
          { value: 'two', label: '完整' },
        ],
      },
    ]),
  )
  await expect(slider).toHaveCount(0)
  await expect(button).toHaveText('简洁')
  await button.click()
  await expect(panel.locator('.model-option')).toHaveText(['简洁', '完整'])
  await expect(panel.locator('.model-name,.model-top,.catalog-loader,.tier')).toHaveCount(0)
  await page.evaluate(() => (window as any).stage([]))
  await expect(panel).toHaveCount(0)
  await expect(button).toHaveCount(0)
})
test('reference picker includes files and folders, preserves device and sends no upload', async ({
  page,
}) => {
  await open(page)
  await page.getByLabel('添加附件').click()
  await page.getByText('引用文件', { exact: true }).click()
  const dialog = page.locator('.folder-picker')
  await dialog.getByRole('button', { name: 'MacBook Pro' }).click()
  await expect(dialog.locator('aside button[aria-pressed=true]')).toHaveCount(1)
  await dialog.getByRole('option', { name: 'README.md' }).click()
  await dialog
    .getByRole('option', { name: /Documents/ })
    .locator('.ref-toggle')
    .click()
  await expect(dialog.getByText('已选择 2 项')).toBeVisible()
  if (process.env.PT_REVIEW && test.info().project.name === 'mac-webkit')
    await dialog.screenshot({ path: process.env.PT_REVIEW + '/files.png' })
  await dialog.getByText('选择', { exact: true }).click()
  const editor = page.locator('.thread-main .thread-editor')
  await expect(editor.locator('.pt-refs button')).toHaveCount(2)
  const input = editor.locator('textarea')
  await input.fill('查一下')
  await input.press('Enter')
  await expect
    .poll(() => page.evaluate(() => (window as any).inputs.find((e: any) => e.op === 'send')))
    .toMatchObject({
      text: '查一下\npt @device:local · "/home/dev/README.md"\npt @device:local · "/home/dev/Documents"',
      files: [],
    })
})
test('at menu follows Desktop boundaries, accepts Chinese queries and preserves undo and redo', async ({
  page,
}) => {
  await open(page)
  const input = page.locator('.thread-main .thread-editor textarea')
  const menu = page.locator('.pt-mentions')
  for (const text of ['a@', 'ssh dev@', '@device:', '请在@', '，@', '@ ', '【@\n未触发']) {
    await input.fill(text)
    await expect(menu).toHaveCount(0)
  }
  await input.fill('（@')
  await expect(menu.getByText('MacBook Pro')).toBeVisible()
  await input.press('Escape')
  await input.pressSequentially('Mac')
  await expect(menu).toHaveCount(0)
  await input.fill('')
  await input.pressSequentially('@MacBook P')
  await expect(menu.getByText('MacBook Pro')).toBeVisible()
  await input.fill('请在 @')
  await expect(menu.getByText('MacBook Pro')).toBeVisible()
  await shot(page, 'at-menu', 226)
  await input.dispatchEvent('compositionstart')
  await expect(menu).toHaveCount(0)
  await input.dispatchEvent('compositionend')
  await input.fill('请在 @本机')
  await expect(menu.getByRole('option')).toHaveCount(1)
  await input.press('Tab')
  await expect(input).toHaveValue('请在 @MacBook Pro ')
  await input.press('Control+z')
  await expect(input).toHaveValue('请在 @本机')
  await input.press('Control+Shift+z')
  await expect(input).toHaveValue('请在 @MacBook Pro ')
  await input.press('Enter')
  await expect
    .poll(() => page.evaluate(() => (window as any).inputs.find((e: any) => e.op === 'send')?.text))
    .toContain('pt @device:local')
})
test('at menu ignores pasted triggers and selections until a new trigger is typed', async ({ page }) => {
  await open(page)
  const input = page.locator('.thread-main .thread-editor textarea')
  const menu = page.locator('.pt-mentions')
  await input.focus()
  await input.evaluate((el: HTMLTextAreaElement) => {
    const set = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value')!.set!
    set.call(el, '请查 @')
    el.setSelectionRange(el.value.length, el.value.length)
    el.dispatchEvent(
      new InputEvent('input', { bubbles: true, inputType: 'insertFromPaste', data: el.value }),
    )
  })
  await expect(input).toHaveValue('请查 @')
  await input.pressSequentially('Mac')
  await expect(menu).toHaveCount(0)
  await input.pressSequentially(' @')
  await expect(menu).toBeVisible()
  await input.press('Shift+ArrowLeft')
  await expect(menu).toHaveCount(0)
})
test('drop attaches only to the target room, including the message area', async ({ page }) => {
  await open(page)
  await page.getByLabel('对话面板', { exact: true }).click()
  await page.getByRole('button', { name: '新建侧边聊天' }).click()
  const side = page.locator('.thread-companion:visible')
  await expect(side.locator('.thread-log')).toBeVisible()
  await side.locator('.thread-log').evaluate((el) => {
    const d = new DataTransfer()
    d.items.add(new File(['abc'], 'test.txt', { type: 'text/plain' }))
    const event = (kind: string) => {
      const e = new Event(kind, { bubbles: true, cancelable: true })
      Object.defineProperty(e, 'dataTransfer', { value: d })
      el.dispatchEvent(e)
    }
    event('dragover')
    if (!el.closest('[data-file-drop]')) throw Error('missing highlight')
    event('drop')
  })
  await expect(side).not.toHaveAttribute('data-file-drop')
  await expect(side).toContainText('test.txt')
  await expect(page.locator('.thread-main')).not.toContainText('test.txt')
})

test('at conversation exposes tools only for the selected chat without pasting the transcript', async ({
  page,
}) => {
  await open(page)
  await page.getByRole('button', { name: '新建对话', exact: true }).first().click()
  const input = page.locator('.new-chat textarea')
  await input.fill('@')
  const menu = page.locator('.pt-mentions')
  await expect(menu.locator('button[data-section]')).toHaveCount(1)
  if (process.env.PT_REVIEW && test.info().project.name === 'mac-webkit')
    await menu.screenshot({ path: process.env.PT_REVIEW + '/at-chat.png' })
  await menu.locator('button[data-section]').click()
  await input.press('Enter')
  await expect
    .poll(() => page.evaluate(() => (window as any).inputs.find((e: any) => e.op === 'send')?.text))
    .toMatch(/pt chat [0-9a-f-]+ --last 10/)
  expect(await page.evaluate(() => (window as any).references?.chats.length)).toBe(1)
  const chosen = await page.evaluate(() => (window as any).references)
  expect(chosen.sendTo).toEqual(chosen.chats)
})

test('an explicit invitation allows only the selected conversation for this turn', async ({ page }) => {
  await open(page)
  await page.getByRole('button', { name: '新建对话', exact: true }).first().click()
  const input = page.locator('.new-chat textarea')
  await input.fill('先运行 git status，再和 @')
  await page.locator('.pt-mentions button[data-section]').click()
  await input.pressSequentially('商量一下，看能否优化，不要改代码')
  await input.press('Enter')
  await expect
    .poll(() => page.evaluate(() => (window as any).inputs.find((e: any) => e.op === 'send')?.text))
    .toMatch(/pt chat [0-9a-f-]+ --send .*?--wait --request/)
  const ref = await page.evaluate(() => (window as any).references)
  expect(ref.sendTo).toEqual(ref.chats)
  expect(ref.sendTo).toHaveLength(1)
  await expect(page.getByRole('group', { name: '执行命令' })).toBeVisible()
  expect(
    await page.evaluate(() =>
      (window as any).reports?.filter((e: any) => e.op === 'finishReference').map((e: any) => e.status),
    ),
  ).toEqual(['accepted'])
  await page.getByRole('button', { name: '拒绝', exact: true }).click()
  await expect
    .poll(() =>
      page.evaluate(() =>
        (window as any).reports
          ?.filter((e: any) => e.op === 'finishReference')
          .map((e: any) => e.status),
      ),
    )
    .toEqual(['accepted', 'release'])
})
