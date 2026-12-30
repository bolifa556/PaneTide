import { test, expect, type Page } from '@playwright/test'
import { mockIpc, startChat } from './ipc'
async function openThread(page: Page) {
  await mockIpc(page)
  await page.goto('/')
  await page.locator('.welcome-add').click()
  await page.locator('.quick-host:enabled').first().click()
  await page.getByRole('button', { name: '进入', exact: true }).click()
  await page.locator('.choose-agent').click()
  await page.locator('.agent-options [role=group] [role=menuitem]').last().click()
  await startChat(page)
  await expect(page.locator('.thread-main textarea')).toBeEnabled()
}

test('long structured history stays stable during streaming', async ({ page }, info) => {
  await openThread(page)
  await page.evaluate(() => {
    const emit = (window as any).emitChat
    for (let i = 0; i < 250; i++) {
      for (const [key, kind, text] of [
        ['u', 'userMessage', '检查项目 ' + i],
        ['a', 'agentMessage', '**核对结果**\n\n已检查工作区。'],
        ['e', 'turnEnd', ''],
      ])
        emit({ type: 'item', turnId: 'turn' + i, id: key + i, kind, text, status: 'completed' })
    }
    emit({ type: 'working', turnId: 'live' })
  })
  const list = page.locator('.thread-main .thread-question')
  await expect(list).toHaveCount(250)
  // Frame spacing alone can conceal work done between two refreshes.
  // Measure only the renderer's work during streaming, not initial boot.
  const cdp = info.project.name === 'chromium' ? await page.context().newCDPSession(page) : null
  await cdp?.send('Performance.enable')
  const sample = async () =>
    Object.fromEntries(
      ((await cdp?.send('Performance.getMetrics'))?.metrics || []).map(({ name, value }) => [
        name,
        value,
      ]),
    )
  const start = await sample()
  const result = await page.evaluate(async () => {
    const el = document.querySelector('.thread-main .thread-log')!
    const first = el.querySelector('.thread-question')
    el.scrollTop = 1100
    const frame = () => new Promise<number>((r) => requestAnimationFrame(r))
    await frame()
    let t = await frame()
    const intervals = []
    for (let i = 0; i < 90; i++) {
      ;(window as any).emitChat({
        type: 'delta',
        turnId: 'live',
        id: 'last',
        text: '写入第' + i + '段。',
      })
      const now = await frame()
      intervals.push(now - t)
      t = now
    }
    await frame()
    intervals.sort((a, b) => a - b)
    return {
      p50: intervals[45],
      p95: intervals[85],
      over33: intervals.filter((i) => i > 33.4).length,
      scroll: el.scrollTop,
      stable: first === el.querySelector('.thread-question'),
    }
  })
  if (cdp) {
    const end = await sample()
    const ms = (key: string) => Math.round(1000 * (end[key] - start[key]))
    console.log(
      'renderer ms',
      JSON.stringify({
        tasks: ms('TaskDuration'),
        script: ms('ScriptDuration'),
        layout: ms('LayoutDuration'),
        style: ms('RecalcStyleDuration'),
      }),
    )
    await cdp.detach()
  }
  console.log('250 turns / 90 frames', info.project.name, JSON.stringify(result))
  expect(result.stable).toBe(true)
  expect(Math.abs(result.scroll - 1100)).toBeLessThan(2)
  await expect(page.locator('.thread-main')).toContainText('写入第89段。')
})

test('streaming keeps code, math, line wrapping and scroll state stable as more text arrives', async ({
  page,
}, info) => {
  await openThread(page)
  await page.evaluate(() => {
    const emit = (window as any).emitChat
    const code = Array.from(
      { length: 240 },
      (_, n) => 'const key' + n + ' = Math.max(1, ' + n + ') // 行 ' + n,
    ).join('\n')
    emit({ type: 'working', turnId: 'render' })
    emit({
      type: 'item',
      id: 'answer',
      kind: 'agentMessage',
      turnId: 'render',
      text: ['下方为 **示例**，使用公式 $x^2+y^2$。', '', '```js', code, '```', '', '后续结论'].join(
        '\n',
      ),
    })
  })
  const source = page.locator('.thread-main .pt-code')
  await expect(source.locator('.hljs-keyword').first()).toBeAttached()
  await expect(page.locator('.thread-main math')).toHaveCount(1)
  const wrap = source.getByLabel('自动换行')
  await wrap.click()
  await expect(wrap).toHaveAttribute('aria-pressed', 'true')
  const cdp = info.project.name === 'chromium' ? await page.context().newCDPSession(page) : null
  await cdp?.send('Performance.enable')
  const duration = async () =>
    (await cdp?.send('Performance.getMetrics'))?.metrics.find((m) => m.name === 'ScriptDuration')
      ?.value || 0
  const start = await duration()
  const m = await page.evaluate(async () => {
    const article = document.querySelector('.thread-main article')!
    const code = article.querySelector('pre')!
    const formula = article.querySelector('math')
    code.scrollTop = 180
    const frame = () => new Promise<number>((r) => requestAnimationFrame(r))
    await frame()
    let before = await frame()
    const samples = []
    for (let i = 0; i < 40; i++) {
      ;(window as any).emitChat({
        type: 'delta',
        id: 'answer',
        kind: 'agentMessage',
        turnId: 'render',
        text: '，更新第' + i + '段',
      })
      const now = await frame()
      samples.push(now - before)
      before = now
    }
    await frame()
    samples.sort((a, b) => a - b)
    return {
      p95: samples[37],
      over33: samples.filter((x) => x > 33.4).length,
      scroll: article.querySelector('pre')!.scrollTop,
      code: code === article.querySelector('pre'),
      math: formula === article.querySelector('math'),
    }
  })
  const end = await duration()
  await cdp?.detach()
  console.log(
    'streamed code',
    info.project.name,
    JSON.stringify({ ...m, ...(cdp ? { scriptMs: Math.round((end - start) * 1000) } : {}) }),
  )
  await expect(page.locator('.thread-main article')).toContainText('更新第39段')
  if (process.env.PT_REVIEW && info.project.name === 'mac-webkit') {
    await page.mouse.move(778, 593)
    await page.screenshot({ path: process.env.PT_REVIEW + '/code.png' })
  }
  await expect(wrap).toHaveAttribute('aria-pressed', 'true', { timeout: 700 })
  expect(m.code).toBe(true)
  expect(m.math).toBe(true)
  expect(Math.abs(m.scroll - 180)).toBeLessThan(2)
})

test('large answer stream keeps prefix selection and code wrap while appending a paragraph', async ({
  page,
}, info) => {
  await openThread(page)
  const cdp = info.project.name === 'chromium' ? await page.context().newCDPSession(page) : null
  await cdp?.send('Performance.enable')
  const snapshot = async () =>
    Object.fromEntries(
      ((await cdp?.send('Performance.getMetrics'))?.metrics || []).map((v) => [v.name, v.value]),
    )
  const initial = await snapshot()
  const length = await page.evaluate(() => {
    const emit = (window as any).emitChat
    const text =
      Array.from({ length: 30 }, (_, i) =>
        [
          '## 第 ' + i + ' 组数据',
          '核对项目 **当前状态** 与各项记录。表格记录仅用于性能对照。'.repeat(4),
          '| 主题 | 内容 |\n| --- | --- |\n| 任务 | 检查记录更新 |\n| 结果 | 通过 |',
          '~~~ts\nconst n=' + i + '\n~~~',
        ].join('\n\n'),
      ).join('\n\n') + '\n\n检查结束。'
    emit({ type: 'working', turnId: 'stream' })
    emit({ type: 'item', id: 'long', kind: 'agentMessage', turnId: 'stream', text })
    return text.length
  })
  const body = page.locator('.thread-main article')
  await expect(body.locator('table')).toHaveCount(30)
  await expect(body.locator('.hljs-keyword')).toHaveCount(30)
  await body.locator('[aria-label="自动换行"]').first().click()
  await page.waitForTimeout(300)
  const start = await snapshot()
  const following = !!process.env.PT_FOREGROUND
  const sample = await page.evaluate(async (following) => {
    const el = document.querySelector('.thread-log')!
    const first = el.querySelector('h2')!
    const range = document.createRange()
    range.selectNodeContents(first)
    const selection = getSelection()!
    selection.removeAllRanges()
    if (!following) selection.addRange(range)
    el.scrollTop = following ? el.scrollHeight : 34
    let shown = 0,
      seen = ''
    const frame = () => new Promise<number>((r) => requestAnimationFrame(r))
    let t = await frame()
    const gaps: number[] = []
    for (let i = 0; i < 42; i++) {
      ;(window as any).emitChat({
        type: 'delta',
        id: 'long',
        kind: 'agentMessage',
        turnId: 'stream',
        text: '更新数据' + i + '。',
      })
      const next = await frame()
      const fragment = el.querySelector('article')!.lastElementChild?.textContent || ''
      if (fragment !== seen) {
        shown++
        seen = fragment
      }
      gaps.push(next - t)
      t = next
    }
    await frame()
    gaps.sort((a, b) => a - b)
    return {
      shown,
      following,
      p95: gaps[39],
      over33: gaps.filter((i) => i > 33.4).length,
      top: el.scrollTop,
      selected: selection.toString(),
      same: first === el.querySelector('h2'),
    }
  }, following)
  await expect(body).toContainText('更新数据41。')
  const end = await snapshot()
  const ms = (k: string) => Math.round(1000 * (end[k] - start[k]))
  if (cdp) {
    await cdp.send('HeapProfiler.collectGarbage')
    const data = await snapshot()
    console.log(
      'large render',
      JSON.stringify({
        script: ms('ScriptDuration'),
        tasks: ms('TaskDuration'),
        layout: ms('LayoutDuration'),
        style: ms('RecalcStyleDuration'),
        retainedMB: Math.round(data.JSHeapUsedSize / 104857.6) / 10,
        docNodes: data.Nodes,
        initialNodes: initial.Nodes,
      }),
    )
    await cdp.detach()
  }
  console.log('large answer', info.project.name, length, JSON.stringify(sample))
  expect(sample.same).toBe(true)
  if (following) expect(sample.shown).toBeGreaterThan(27)
  else expect(sample.selected).toContain('第 0 组数据')
  await expect(body.locator('[aria-label="自动换行"]').first()).toHaveAttribute('aria-pressed', 'true')
})

test('two split streams, foreground navigation and reclaiming hidden views', async ({ page }, info) => {
  await page.setViewportSize({ width: 1460, height: 890 })
  await openThread(page)
  await page.evaluate(() => {
    const w = window as any
    w.firstStream = w.emitChat
  })
  await page.keyboard.press('Meta+Alt+ArrowRight')
  await startChat(page)
  await expect(page.locator('.thread-main')).toHaveCount(2)
  const cdp = info.project.name === 'chromium' ? await page.context().newCDPSession(page) : null
  await cdp?.send('Performance.enable')
  async function measure() {
    if (!cdp) return { heap: 0, nodes: 0 }
    await cdp.send('HeapProfiler.collectGarbage')
    const vals = Object.fromEntries(
      (await cdp.send('Performance.getMetrics')).metrics.map(({ name, value }) => [name, value]),
    )
    return { heap: Math.round(vals.JSHeapUsedSize / 104857.6) / 10, nodes: vals.Nodes }
  }
  const empty = await measure()
  const times = await page.evaluate(async () => {
    const w = window as any
    const streams = [w.firstStream, w.emitChat]
    for (const [k, emit] of streams.entries()) {
      for (let i = 0; i < 140; i++) {
        for (const [id, kind, text] of [
          ['q', 'userMessage', '问题 ' + k + ' / ' + i],
          ['a', 'agentMessage', '## 处理结果\n\n' + ('完成了第 ' + i + ' 次检查。').repeat(4)],
          ['e', 'turnEnd', ''],
        ])
          emit({ type: 'item', id: id + i, turnId: 't' + i, kind, text, status: 'completed' })
      }
      emit({ type: 'working', turnId: 'run' })
    }
    const frame = () => new Promise<number>((ok) => requestAnimationFrame(ok))
    for (let i = 0; i < 10; i++) await frame()
    let t = await frame()
    const samples = []
    for (let i = 0; i < 75; i++) {
      for (const [k, emit] of streams.entries())
        emit({
          type: 'delta',
          id: 'live',
          turnId: 'run',
          kind: 'agentMessage',
          text: '输出' + k + '-' + i + '。',
        })
      const now = await frame()
      samples.push(now - t)
      t = now
    }
    samples.sort((a, b) => a - b)
    return { p95: samples[71], over33: samples.filter((x) => x > 33.4).length }
  })
  await expect(page.locator('.thread-main').nth(0)).toContainText('输出0-74。')
  await expect(page.locator('.thread-main').nth(1)).toContainText('输出1-74。')
  const loaded = await measure()
  await page.getByRole('button', { name: '外观设置', exact: true }).first().click()
  await page.evaluate(() => {
    const w = window as any
    w.firstStream({ type: 'thinking', turnId: 'run', id: 'note', text: 'Hidden' })
    window.dispatchEvent(new Event('panetide:memory-pressure'))
  })
  await expect(page.locator('.thread-main .pt-turn')).toHaveCount(0)
  const parked = await measure()
  await page.keyboard.press('Escape')
  await expect(page.locator('.thread-main .thread-question')).toHaveCount(280)
  await expect(page.locator('.thread-main').nth(1)).toContainText('输出1-74。')
  console.log('split 2x140', info.project.name, JSON.stringify({ times, empty, loaded, parked }))
  await cdp?.detach()
})
