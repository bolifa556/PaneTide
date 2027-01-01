import { test, expect, type Page } from '@playwright/test'
import { mockIpc } from './ipc'

async function open(page: Page, extra: Record<string, string> = {}) {
  await mockIpc(page)
  await page.goto('/')
  await page.evaluate((instances) => {
    const w = window as any
    w.mockInstances = {
      ...instances,
      'Codex:/usr/bin/codex': '00000000-0000-4000-a000-000000000005',
      'Qoder:/bin/qoderclicn': 'qa-qoder',
      'Antigravity:/bin/agy': 'qa-agy',
    }
    w.structuredHistory = 'codex'
    w.nativeDelete = true
    w.testName = '优化列表'
    w.transcript = [
      { type: 'historyStart' },
      { type: 'item', id: 'q', turnId: 'one', kind: 'userMessage', text: '检查滚动位置' },
      {
        type: 'item',
        id: 'cmd',
        turnId: 'one',
        kind: 'commandExecution',
        text: 'not-visible',
        output: 'do not send',
      },
      { type: 'item', id: 'a', turnId: 'one', kind: 'agentMessage', text: '已定位问题。' },
      { type: 'item', id: 'end', turnId: 'one', kind: 'turnEnd', status: 'completed', text: '' },
      { type: 'historyEnd', more: false },
    ]
    w.baseReplay = w.transcript
    w.onInput = (m: any, emit: (o: object) => void) => {
      if (m.op !== 'send') return false
      const id = 'turn-' + m.text
      if (m.continuation) emit({ type: 'contextReceipt', token: m.continuation.token, received: true })
      emit({ type: 'accepted', requestId: m.requestId, turnId: id })
      emit({ type: 'working', turnId: id })
      emit({
        type: 'item',
        kind: 'userMessage',
        id: 'ask-' + id,
        text: m.text,
        turnId: id,
        requestId: m.requestId,
        images: m.files
          ?.filter((f: any) => f.image)
          .map((_: unknown, i: number) => ({ id: 'echo-' + i, name: 'old.png' })),
      })
      emit({
        type: 'item',
        kind: 'agentMessage',
        id: 'ans-' + id,
        text: w.consultationAnswer || '已完成' + m.text,
        turnId: id,
      })
      emit({ type: 'item', kind: 'turnEnd', id: 'end-' + id, turnId: id, status: 'completed', text: '' })
      emit({ type: 'done', turnId: id, status: 'completed' })
      return true
    }
  }, extra)
  await page.locator('.welcome-add').click()
  await page.locator('.quick-host:enabled').first().click()
  await page.getByLabel('返回工作区', { exact: true }).click()
  await page.locator('[data-chat="chat0"]').first().click()
  await expect(page.locator('.pane.active .thread-main')).toContainText('已定位问题。')
}
async function dialog(page: Page, option = '切换 Agent') {
  await page.locator('.chat.current [data-chat]').first().click({ button: 'right' })
  await page.getByRole('menuitem', { name: option, exact: true }).click()
  const d = page.locator('.transfer-dialog')
  await expect(d).toBeVisible()
  return d
}
const field = (page: Page) => page.locator('.pane.active .thread-editor textarea')
async function shot(page: Page, name: string) {
  if (test.info().project.name === 'mac-webkit' && process.env.PT_REVIEW) {
    await page.waitForTimeout(210)
    await page.screenshot({ path: process.env.PT_REVIEW + '/' + name + '.png' })
  }
}
async function send(page: Page, text: string) {
  const input = field(page)
  await expect(input).toBeEnabled()
  await input.fill(text)
  await input.press('Enter')
  await expect(page.locator('.pane.active .thread-main')).toContainText('已完成' + text)
  return page.evaluate(() => (window as any).inputs.filter((m: any) => m.op === 'send').at(-1))
}
async function startTransfer(page: Page, name: string, newChat = false) {
  const d = await dialog(page)
  await d.locator('.transfer-list button').filter({ hasText: name }).last().click()
  if (newChat) await d.getByRole('group', { name: '切换方式' }).getByText('转换为新对话').click()
  await shot(page, newChat ? 'transfer-copy' : 'transfer')
  await page.evaluate(() => {
    ;(window as any).transcript = []
  })
  await d.locator('.actions .primary').click()
  await expect(d).toHaveCount(0)
  await expect(page.locator('.pane.active .agent-stamp')).toHaveAttribute('aria-label', new RegExp(name))
  await expect(page.locator('.pane.active .thread-main')).toContainText('检查滚动位置')
}
test('reuse original chat, transfer new turns once, reserve only one native ID per instance', async ({
  page,
}) => {
  await open(page)
  await startTransfer(page, 'Qoder CN')
  expect(
    await page
      .locator('.chat [data-chat]')
      .evaluateAll(
        (nodes) =>
          new Set(
            nodes
              .filter((n) => n.textContent?.includes('优化列表'))
              .map((n) => n.getAttribute('data-chat')),
          ).size,
      ),
  ).toBe(1)
  expect(await page.evaluate(() => (window as any).stats.attach)).toBe(1)
  const m = await send(page, '调整间距')
  expect(m.continuation.items).toEqual([
    { role: 'user', text: '检查滚动位置' },
    { role: 'assistant', text: '已定位问题。' },
  ])
  expect((await send(page, '再看一遍')).continuation).toBeUndefined()
  await startTransfer(page, 'Codex')
  await page.evaluate(() => {
    const w = window as any
    w.transcript = [{ type: 'historyStart' }, { type: 'historyEnd', more: true }]
    const handle = w.onInput
    w.onInput = (m: any, emit: (p: object) => void) => {
      if (m.op !== 'archivePage') return handle(m, emit)
      emit({ type: 'archiveStart' })
      for (const item of w.baseReplay.slice(1, -1)) emit(item)
      emit({ type: 'archiveEnd', more: false, beforeTurn: 'one' })
      return true
    }
  })
  expect(await page.evaluate(() => (window as any).stats.attach)).toBe(2)
  const next = await send(page, '总结')
  expect(next.continuation.items.map((i: any) => i.text)).toEqual([
    '调整间距',
    '已完成调整间距',
    '再看一遍',
    '已完成再看一遍',
  ])
  const requests = await page.evaluate(() => (window as any).openRequests)
  expect(requests[0].chatId).toBe(requests[2].chatId)
  expect(requests[2].restoreOnly).toBeTruthy()
  await expect(page.locator('.thread-main .pt-user')).toHaveCount(4)
  await expect(page.locator('.pt-provider-change')).toHaveText(['由 Qoder CN 继续', '由 Codex 继续'])
  await shot(page, 'transfer-history')
})
test('pending transfer shows the submitted question and agent before the native connection returns', async ({
  page,
}) => {
  await open(page)
  await startTransfer(page, 'Qoder CN')
  await page.evaluate(() => {
    const w = window as any
    w.attachBarrier = new Promise((r) => (w.resumeAttach = r))
  })
  await field(page).fill('从刚才的位置继续')
  await field(page).press('Enter')
  const main = page.locator('.pane.active .thread-main')
  await expect(main.locator('.pt-starting')).toContainText('正在启动 Qoder CN')
  await expect(main.locator('.pt-provider-change')).toHaveText('由 Qoder CN 继续')
  await expect(main.locator('.pt-pending')).toContainText('从刚才的位置继续')
  const bubble = main.locator('.pt-user').last()
  const top = await bubble.evaluate((el) => el.getBoundingClientRect().top)
  await shot(page, 'transfer-pending')
  await page.evaluate(() => (window as any).resumeAttach())
  await expect(main).toContainText('已完成从刚才的位置继续')
  await expect(main.locator('.pt-pending')).toHaveCount(0)
  await expect(main.locator('.pt-user')).toHaveCount(2)
  await expect(main.locator('.pt-provider-change')).toHaveCount(1)
  expect(Math.abs((await bubble.evaluate((el) => el.getBoundingClientRect().top)) - top)).toBeLessThan(2)
})
test('offline restart retains one chat, current agent, complete transcript and original draft after switching', async ({
  page,
}) => {
  await open(page)
  await startTransfer(page, 'Qoder CN')
  await send(page, '离线前的问题')
  await field(page).fill('未发出的草稿')
  await page.evaluate(async () => {
    await (window as any).panetideFlush()
  })
  await page.addInitScript(() => {
    const w = window as any
    w.restoreError = '需要验证身份'
    Object.defineProperty(navigator, 'clipboard', {
      configurable: true,
      value: {
        write: async (items: ClipboardItem[]) => {
          w.copied = await (await items[0].getType('text/plain')).text()
        },
      },
    })
  })
  await page.reload()
  await expect(page.locator('.pane.active .agent-stamp')).toHaveAttribute('aria-label', /Qoder CN/)
  await expect(page.locator('.pane.active .pt-user')).toHaveCount(2)
  await expect(field(page)).toHaveValue('未发出的草稿')
  expect(
    await page
      .locator('.chat [data-chat]')
      .evaluateAll(
        (nodes) =>
          new Set(
            nodes
              .filter((n) => n.textContent?.includes('优化列表'))
              .map((n) => n.getAttribute('data-chat')),
          ).size,
      ),
  ).toBe(1)
  await shot(page, 'transfer-offline')
  await page.locator('.chat.current [data-chat]').first().click({ button: 'right' })
  await page.getByRole('menuitem', { name: '复制对话' }).click()
  await expect.poll(() => page.evaluate(() => (window as any).copied)).toContain('已完成离线前的问题')
  const markdown = await page.evaluate(() => (window as any).copied)
  expect(markdown).toContain('## Codex\n\n已定位问题。')
  expect(markdown).toContain('## Qoder CN\n\n已完成离线前的问题')
  expect(markdown).not.toContain('do not send')
  expect(markdown).not.toContain('未发出的草稿')
  expect(await page.evaluate(() => (window as any).stats.attach)).toBe(0)
})
test('copy to another agent keeps source and asks for no new process until submit', async ({ page }) => {
  await open(page)
  await startTransfer(page, 'Antigravity', true)
  await expect(page.locator('.chat.current').first()).toContainText('优化列表（2）')
  expect(await page.evaluate(() => (window as any).stats.attach)).toBe(1)
  await send(page, '修改')
  await page.locator('.chat [data-chat=chat0]').first().click()
  await expect(page.locator('.pane.active .thread-main')).not.toContainText('已完成修改')
})
test('stale provider history blocks submission without inventing a replacement', async ({ page }) => {
  await open(page)
  await startTransfer(page, 'Qoder CN')
  await send(page, '调整间距')
  await startTransfer(page, 'Codex')
  await page.evaluate(() => {
    const w = window as any
    w.transcript = w.baseReplay.map((p: any) => ({ ...p, turnId: p.turnId ? 'other' : undefined }))
  })
  const input = field(page)
  await input.fill('不应发送')
  await input.press('Enter')
  const warning = page.locator('.transfer-dialog')
  await expect(warning).toContainText('原生会话已变化')
  await expect(warning.locator('.actions .primary')).toHaveText('转换为新对话')
  await expect(warning.locator('[aria-pressed=true]').last()).toContainText('Codex')
  await shot(page, 'transfer-conflict')
  await warning.getByRole('button', { name: '取消' }).click()
  await expect(page.locator('.pane.active .agent-stamp')).toHaveAttribute('aria-label', /Qoder CN/)

  await expect(input).toHaveValue('不应发送')
  expect(
    await page.evaluate(() => (window as any).inputs.filter((m: any) => m.op === 'send').length),
  ).toBe(1)
})

test('returning to an ACP instance reconciles a missing first question and imports only newer turns', async ({
  page,
}) => {
  await open(page)
  await startTransfer(page, 'Qoder CN')
  await send(page, '检查项目')
  await startTransfer(page, 'Codex')
  await page.evaluate(() => {
    const w = window as any
    w.transcript = w.baseReplay
  })
  await send(page, '核对进度')
  await startTransfer(page, 'Qoder CN')
  await page.evaluate(() => {
    ;(window as any).transcript = [
      { type: 'delta', id: 'orphan', kind: 'agentMessage', replayed: true, text: '已完成检查项目' },
    ]
  })
  const posted = await send(page, '继续之前的工作')
  expect(posted.continuation.items.map((it: any) => it.text)).toEqual(['核对进度', '已完成核对进度'])
  const requests = await page.evaluate(() => (window as any).openRequests)
  expect(requests[1].chatId).toBe(requests[3].chatId)
  await expect(page.locator('.thread-main .pt-user')).toHaveCount(4)
})
test('different question with the same answer is a conflict, preserving the prior working agent', async ({
  page,
}) => {
  await open(page)
  await startTransfer(page, 'Qoder CN')
  await send(page, '核对进度')
  await startTransfer(page, 'Codex')
  await page.evaluate(() => {
    const w = window as any
    w.transcript = w.baseReplay
  })
  await send(page, '继续')
  await startTransfer(page, 'Qoder CN')
  await page.evaluate(() => {
    ;(window as any).transcript = [
      {
        type: 'delta',
        id: 'new-q',
        kind: 'userMessage',
        replayed: true,
        text: '来自其他客户端的不同问题',
      },
      { type: 'delta', id: 'new-a', kind: 'agentMessage', replayed: true, text: '已完成核对进度' },
    ]
  })
  const input = field(page)
  await input.fill('保留这条草稿')
  await input.press('Enter')
  const warning = page.locator('.transfer-dialog')
  await expect(warning).toContainText('原生会话已变化')
  await expect(page.locator('.pane.active .agent-stamp')).toHaveAttribute('aria-label', /Codex/)
  expect(
    await page.evaluate(() => (window as any).inputs.filter((m: any) => m.op === 'send').length),
  ).toBe(2)
  await expect(warning.locator('.actions .primary')).toHaveText('转换为新对话')
  await page.evaluate(() => {
    ;(window as any).transcript = []
  })
  await warning.locator('.actions .primary').click()
  await expect(warning).toHaveCount(0)
  await expect(page.locator('.chat.current').first()).toContainText('优化列表（2）')
  expect(await page.evaluate(() => (window as any).stats.attach)).toBe(4)
})
test('transfer and history UI stays readable in all five appearances and on a compact screen', async ({
  page,
}) => {
  test.skip(!process.env.PT_REVIEW || test.info().project.name !== 'mac-webkit', 'visual review')
  await open(page)
  for (const theme of ['浅色', '深色', '晨雾', '星云', '潮汐']) {
    await page.getByRole('button', { name: '外观设置', exact: true }).first().click()
    await page.getByText(theme, { exact: true }).first().click()
    await page.keyboard.press('Escape')
    const d = await dialog(page)
    await page.mouse.move(20, 100)
    await page.waitForTimeout(200)
    await d.screenshot({ path: process.env.PT_REVIEW + '/switch-' + theme + '.png' })
    const metrics = await d.evaluate((el) => [
      el.scrollWidth,
      el.clientWidth,
      el.getBoundingClientRect().top,
    ])
    expect(metrics[0]).toBeLessThanOrEqual(metrics[1] + 1)
    expect(metrics[2]).toBeGreaterThan(0)
    await d.getByText('取消').click()
  }
  const d = await dialog(page)
  await page.setViewportSize({ width: 560, height: 393 })
  await expect(d.locator('.primary')).toBeInViewport()
  await shot(page, 'switch-compact')
})

test('branch to a different agent at an early reply keeps the boundary, the project and the untouched source', async ({
  page,
}) => {
  await open(page)
  await send(page, '不要带入分支的后续内容')
  const main = page.locator('.pane.active .thread-main')
  await main.locator('.pt-response').first().getByLabel('从本轮创建分支').click()
  const d = page.locator('.transfer-dialog')
  await d.locator('.transfer-list button').filter({ hasText: 'Qoder CN' }).click()
  await shot(page, 'branch-target')
  await page.evaluate(() => {
    ;(window as any).transcript = []
  })
  await d.getByRole('button', { name: '创建分支', exact: true }).click()
  await expect(d).toHaveCount(0)
  await expect(main.locator('.pt-source')).toHaveText('分支自「优化列表」')
  await expect(page.locator('.chat.current').first()).toContainText('优化列表（2）')
  await expect(main.locator('.pt-user')).toHaveCount(1)
  await expect(main).not.toContainText('不要带入')
  const m = await send(page, '只看这里')
  expect(m.continuation.items.map((v: any) => v.text)).toEqual(['检查滚动位置', '已定位问题。'])
  const requests = await page.evaluate(() => (window as any).openRequests)
  expect(requests).toHaveLength(2)
  expect(requests[0].chatId).not.toBe(requests[1].chatId)
  await main.locator('.pt-source').click()
  await expect(main).toContainText('不要带入分支的后续内容')
  await expect(main).not.toContainText('只看这里')
})
test('direct branch and editing in a new branch preserve source, draft and numbered titles', async ({
  page,
}) => {
  await open(page)
  const main = page.locator('.pane.active .thread-main')
  await send(page, '修改并发送这条')
  await send(page, '这是后续的消息')
  await main.locator('.pt-user').nth(1).click({ button: 'right' })
  await page.getByRole('menuitem', { name: '在新分支中编辑' }).click()
  const d = page.locator('.transfer-dialog')
  await d.locator('.transfer-list button').filter({ hasText: 'Antigravity' }).click()
  await page.evaluate(() => {
    ;(window as any).transcript = []
  })
  await d.getByRole('button', { name: '创建分支', exact: true }).click()
  await expect(field(page)).toHaveValue('修改并发送这条')
  await expect(main.locator('.pt-user')).toHaveCount(1)
  expect(await page.evaluate(() => (window as any).stats.attach)).toBe(1)
  await main.locator('.pt-source').click()
  await expect(main).toContainText('这是后续的消息')
  await page.locator('.chat.current [data-chat]').first().click({ button: 'right' })
  await expect(page.getByRole('menuitem', { name: '切换 Agent' })).toBeVisible()
  await expect(page.getByRole('menuitem', { name: '创建聊天分支' })).toHaveCount(0)
  await shot(page, 'chat-menu')
  await page.keyboard.press('Escape')
  await main.locator('.pt-response').last().getByLabel('从本轮创建分支').click()
  await d.locator('.transfer-list button').filter({ hasText: 'Qoder CN' }).click()
  await d.getByRole('button', { name: '创建分支', exact: true }).click()
  await expect(page.locator('.chat.current').first()).toContainText('优化列表（3）')
  await expect(main.locator('.pt-user')).toHaveCount(3)
  expect(await page.evaluate(() => (window as any).stats.attach)).toBe(1)
})
for (const mode of ['normal', 'stale', 'return', 'interrupted'] as const) {
  test('one click removes the full transfer · ' + mode, async ({ page }) => {
    await open(page)
    if (mode === 'stale')
      await page.evaluate(() => {
        ;(window as any).nativeDelete = false
      })
    await startTransfer(page, 'Qoder CN')
    await send(page, '准备清理')
    if (mode === 'return') await startTransfer(page, 'Codex')
    if (mode === 'interrupted')
      await page.evaluate(() => {
        ;(window as any).failDeleteAt = 2
      })
    await page.locator('.chat.current [data-chat]').first().click({ button: 'right' })
    await page.getByRole('menuitem', { name: '删除', exact: true }).click()
    await expect(page.locator('.dialog')).toHaveCount(0)
    await expect(page.locator('.chat [data-chat=chat0]')).toHaveCount(0)
    await expect
      .poll(() => page.evaluate(() => (window as any).deletions?.slice(0, 2).map((d: any) => d.native)))
      .toEqual([true, true])
    await expect.poll(() => page.evaluate(() => sessionStorage.getItem('library:chat0:'))).toBeNull()
    if (mode === 'interrupted') {
      await expect
        .poll(() => page.evaluate(() => (window as any).deletions.map((d: any) => d.chatId).slice(-2)))
        .toEqual(['chat0', 'chat0'])
      expect(await page.evaluate(() => (window as any).deletions.length)).toBe(3)
    }
  })
}

test('two Codex installations on one server switch by instance and resume the original native record', async ({
  page,
}) => {
  await open(page, { 'Codex:/opt/second/bin/codex': 'other-codex' })
  const choose = async (file: string) => {
    const d = await dialog(page)
    const row = d.locator('.transfer-list button').filter({ hasText: 'Codex' })
    await expect(row).toHaveCount(1)
    await expect(row).toHaveAttribute('title', file)
    await expect(row.locator('small')).toContainText(file.includes('second') ? 'second' : '/usr/bin')
    if (file.includes('second')) await shot(page, 'switch-instance')
    await row.click()
    await page.evaluate(() => {
      ;(window as any).transcript = []
    })
    await d.locator('.actions .primary').click()
    await expect(d).toHaveCount(0)
    await expect(page.locator('.pane.active .thread-main')).toContainText('检查滚动位置')
  }
  await choose('/opt/second/bin/codex')
  const second = await send(page, '检查构建')
  expect(second.continuation.items.map((i: any) => i.text)).toEqual(['检查滚动位置', '已定位问题。'])
  await choose('/usr/bin/codex')
  await page.evaluate(() => {
    const w = window as any
    w.transcript = w.baseReplay
  })
  const original = await send(page, '继续核实')
  expect(original.continuation.items.map((i: any) => i.text)).toEqual(['检查构建', '已完成检查构建'])
  const ids = await page.evaluate(() => {
    const w = window as any
    return {
      created: w.created.map((r: any) => [r.id, r.instance]),
      attached: w.openRequests.map((r: any) => r.chatId),
    }
  })
  expect(ids.created).toHaveLength(1)
  expect(ids.created[0][1]).toEqual('other-codex')
  expect(ids.attached).toEqual(['chat0', ids.created[0][0], 'chat0'])
  await expect(page.locator('.pane.active .pt-user')).toHaveCount(3)
})

test('included history attachments follow the new model exactly once without reappearing on the new question', async ({
  page,
}) => {
  await open(page)
  await page.evaluate(() => {
    const w = window as any
    w.fixtureAttachment = Uint8Array.of(137, 80, 78, 71, 13, 10, 26, 10, 1, 2, 3).buffer
    w.emitChat({
      type: 'item',
      id: 'q',
      turnId: 'one',
      kind: 'userMessage',
      text: '检查滚动位置',
      attachments: [{ name: 'old.png', key: 'upload:x:0', type: 'image/png' }],
    })
  })
  await startTransfer(page, 'Qoder CN')
  const first = await send(page, '核对照片')
  expect(first.files).toEqual([expect.objectContaining({ historical: true, image: true })])
  expect(JSON.stringify(first.continuation)).not.toContain('upload:x')
  await expect(page.locator('.thread-main .pt-user').last().locator('img')).toHaveCount(0)
  const next = await send(page, '继续')
  expect(next.files).toEqual([])
  expect(next.continuation).toBeUndefined()
  expect(await page.evaluate(() => (window as any).attachments.length)).toBe(1)
})

test('a consultation enters the live chat once without touching the editor and answers only its caller', async ({
  page,
}) => {
  await open(page)
  const draft = field(page)
  await draft.fill('这条草稿还没写完')
  await page.evaluate(() => {
    const w = window as any
    w.consultationAnswer = '可以。主聊天和侧聊都能沿用现有的消息列表，只需分别保存滚动位置。'
    w.incoming = {
      ticket: { id: 'ticket', source: 'chat1', target: 'chat0', text: '能否复用现有组件？' },
    }
    w.emitPane('panetide-dialogue', 'ticket')
    w.emitPane('panetide-dialogue', 'ticket')
  })
  await expect
    .poll(() =>
      page.evaluate(() => (window as any).reports?.find((r: any) => r.status === 'completed')?.query),
    )
    .toBe('可以。主聊天和侧聊都能沿用现有的消息列表，只需分别保存滚动位置。')
  await expect(draft).toHaveValue('这条草稿还没写完')
  expect(
    await page.evaluate(() => (window as any).inputs.filter((m: any) => m.requestId === 'ticket')),
  ).toHaveLength(1)
  await shot(page, 'consultation')
  await page.getByTitle('打开来源对话').click()
  await expect(page.locator('.pane.active .pane-bar')).toContainText('训练日志检查')
  await page.locator('[data-chat="chat0"]').first().click()
  await expect(draft).toHaveValue('这条草稿还没写完')
})

test('a request wakes an idle terminal once on a connected device', async ({ page }) => {
  await open(page)
  await page.evaluate(() => (window as any).exitChat(87))
  await page.evaluate(() => {
    const w = window as any
    w.incoming = { idle: { id: 'idle', source: 'chat1', target: 'chat0', text: '核对' } }
    w.emitPane('panetide-dialogue', 'idle')
  })
  await expect
    .poll(() =>
      page.evaluate(
        () => (window as any).reports?.find((r: any) => r.status === 'completed')?.requestId,
      ),
    )
    .toBe('idle')
  expect(await page.evaluate(() => (window as any).stats.attach)).toBe(2)
})

test('queue-only consultations wait for a distinct turn and cannot include another user request in their answer', async ({
  page,
}) => {
  await open(page)
  await page.evaluate(() => {
    const w = window as any
    w.emitChat({ type: 'loaded', capabilities: { steer: false } })
    w.emitChat({ type: 'working', turnId: 'other' })
    w.incoming = {
      a: { id: 'a', source: 'chat1', target: 'chat0', text: '核对新布局' },
      b: { id: 'b', source: 'chat1', target: 'chat0', text: '稍后取消' },
    }
    w.emitPane('panetide-dialogue', 'a')
    w.emitPane('panetide-dialogue', 'b')
  })
  const outbox = page.locator('.pt-outbox')
  await expect(outbox.locator('.pt-letter')).toHaveCount(2)
  await expect(outbox.getByRole('button', { name: '立即发送' })).toHaveCount(0)
  await outbox
    .locator('.pt-letter')
    .filter({ hasText: '稍后取消' })
    .getByRole('button', { name: '取消排队' })
    .click()
  const status = (id: string) =>
    page.evaluate((id) => (window as any).reports?.filter((r: any) => r.requestId === id).at(-1), id)
  await expect.poll(() => status('b')).toMatchObject({ status: 'interrupted', query: '' })
  await page.evaluate(() => {
    const w = window as any
    w.onInput = (m: any, emit: (p: any) => void) => {
      if (m.op !== 'send') return false
      const turnId = 'consult'
      emit({ type: 'accepted', requestId: m.requestId, turnId })
      emit({ type: 'working', turnId })
      emit({
        type: 'item',
        kind: 'userMessage',
        requestId: m.requestId,
        turnId,
        text: m.text,
        id: 'from-a',
      })
      emit({ type: 'item', kind: 'userMessage', turnId, text: '补充我的私事', id: 'more' })
      emit({ type: 'item', kind: 'agentMessage', turnId, text: '混合回复', id: 'mixed' })
      emit({ type: 'done', turnId, status: 'completed' })
      return true
    }
    w.emitChat({ type: 'done', turnId: 'other', status: 'completed' })
  })
  await expect.poll(() => status('a')).toMatchObject({ status: 'mixed', query: '' })
  const tickets = await page.evaluate(() =>
    (window as any).inputs.filter((m: any) => ['a', 'b'].includes(m.requestId)),
  )
  expect(tickets).toHaveLength(1)
  expect(tickets[0].steer).toBeFalsy()
})

test('incoming consultations steer a live turn, preserve the editor and withhold mixed output', async ({
  page,
}) => {
  await open(page)
  await field(page).fill('留在这里')
  await page.evaluate(() => {
    const w = window as any
    const turnId = 'running'
    w.emitChat({ type: 'working', turnId })
    w.emitChat({ type: 'item', turnId, kind: 'userMessage', id: 'owner', text: '我的任务' })
    w.onInput = (m: any, emit: (p: any) => void) => {
      if (m.op !== 'send') return false
      emit({ type: 'accepted', requestId: m.requestId, turnId })
      emit({
        type: 'item',
        kind: 'userMessage',
        turnId,
        requestId: m.requestId,
        id: 'note',
        text: m.text,
      })
      emit({ type: 'item', kind: 'agentMessage', turnId, id: 'reply', text: '与原任务混合的答复' })
      emit({ type: 'done', turnId, status: 'completed' })
      return true
    }
    w.incoming = { ticket: { id: 'ticket', source: 'chat1', target: 'chat0', text: '请一起看这个问题' } }
    w.emitPane('panetide-dialogue', 'ticket')
  })
  await expect
    .poll(() => page.evaluate(() => (window as any).reports?.find((r: any) => r.status === 'mixed')))
    .toMatchObject({ query: '' })
  expect(
    await page.evaluate(() => (window as any).inputs.find((m: any) => m.requestId === 'ticket')),
  ).toMatchObject({ steer: true, expectedTurnId: 'running' })
  await expect(field(page)).toHaveValue('留在这里')
})
