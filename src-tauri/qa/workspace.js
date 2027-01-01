;(async () => {
  // WebKit suspends animation frames for an occluded test window. Keep rendering for snapshots only.
  {
    const frame = window.requestAnimationFrame.bind(window),
      cancel = window.cancelAnimationFrame.bind(window)
    window.requestAnimationFrame = (fn) =>
      document.hidden ? -setTimeout(() => fn(performance.now()), 18) : frame(fn)
    window.cancelAnimationFrame = (id) => (id < 0 ? clearTimeout(-id) : cancel(id))
  }
  const emit = (payload) =>
    window.__TAURI_INTERNALS__.invoke('plugin:event|emit', { event: 'panetide-qa', payload })
  window.addEventListener('error', (e) => emit('js-error: ' + e.message))
  window.addEventListener('unhandledrejection', (e) => emit('unhandled: ' + String(e.reason)))
  const wait = (ms) => new Promise((r) => setTimeout(r, ms)),
    q = (s) => document.querySelector(s),
    all = (s) => [...document.querySelectorAll(s)]
  // WebKit reports a layout rectangle even for visibility:hidden rows.
  // A temporarily covered xterm can have both the old and new rows in DOM.
  const visibleDivider = (grid, bottom) =>
    Array.from(grid.querySelectorAll('.xterm-rows > div')).some(
      (row) =>
        /─{8}/.test(row.textContent) &&
        row.getBoundingClientRect().top + 1 < bottom &&
        getComputedStyle(row).visibility === 'visible',
    )
  async function until(fn, name, timeout = 20000) {
    const start = Date.now()
    while (!fn()) {
      if (Date.now() - start > timeout)
        throw new Error(name + ' ' + (q('.error')?.innerText || q('.toast')?.innerText || ''))
      await wait(100)
    }
  }
  const click = (s) => {
    const a = q(s)
    if (!a) throw new Error('missing ' + s)
    a.click()
  }
  const shot = async (k) => {
    await wait(350)
    // WKWebView can suspend presentation of CSS transitions behind another window.
    if (document.hidden) {
      for (const animation of document.getAnimations()) {
        if (Number.isFinite(animation.effect?.getComputedTiming().endTime)) animation.finish()
      }
      await wait(80)
    }
    await emit('shot:' + k)
    await wait(420)
  }
  const setInput = (s, val) => {
    const el = q(s)
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set.call(el, val)
    el.dispatchEvent(new Event('input', { bubbles: true }))
  }
  const splitFromMenu = async (bottom = false) => {
    // These scenarios measure existing PTYs. A new split is only a draft.
    const visible = new Set(all('.pane').map((p) => p.dataset.id))
    const handle = all('[data-chat]').find((el) => !visible.has(el.dataset.chat))
    if (!handle) throw Error('no test terminal available for split')
    const rect = handle.getBoundingClientRect()
    handle.dispatchEvent(
      new MouseEvent('contextmenu', {
        bubbles: true,
        cancelable: true,
        button: 2,
        clientX: rect.x + 10,
        clientY: rect.y + 5,
      }),
    )
    const submenu = () => all('[role=menuitem]').find(el => el.textContent === '在分屏中打开')
    await until(submenu, 'split submenu', 3000)
    submenu().click()
    const action = () =>
      all('[role=menuitem]').find((el) => el.textContent === (bottom ? '移到下方' : '移到右侧'))
    await until(action, 'split menu', 3000)
    action().click()
  }
  const key = (k, shiftKey = false) =>
    document.dispatchEvent(
      new KeyboardEvent('keydown', { key: k, metaKey: true, shiftKey, bubbles: true }),
    )
  try {
    await until(()=>q('.welcome-add'),'workspace')
    click('.welcome-add')
    await until(() => q('.login-box'), 'login')
    if(!all('.quick-host').some(e=>e.querySelector('b').textContent==='__QA_HOST__')){
      click('.host-form .server-heading button')
      await wait(100)
    }
    all('.quick-host').find(e=>e.querySelector('b').textContent==='__QA_HOST__').click()
    await until(()=>q('.server-row')&&!q('.server-entry'),'SSH server',30000)
    const measure = async (n) => {
      await wait(2800)
      await emit(
        'viewport ' +
          innerWidth +
          'x' +
          innerHeight +
          ' dpr=' +
          devicePixelRatio +
          ' ' +
          document.visibilityState,
      )
      await emit('measure-' + n)
      await wait(1600)
    }
    if (window.perf) {
      await measure(0)
      if (!document.hidden) {
        // Measure page callbacks, independently from the later drag workload.
        const samples = []
        for (let i = 0; i < 161 && !document.hidden; i++)
          samples.push(await new Promise(requestAnimationFrame))
        if (samples.length === 161) {
          const hz = 160000 / (samples[160] - samples[0])
          const gaps = samples
            .slice(1)
            .map((t, i) => t - samples[i])
            .sort((a, b) => a - b)
          await emit(
            'foreground callback Hz=' + hz.toFixed(1) + ' p50=' + gaps[80] + ' p95=' + gaps[152],
          )
        }
      }
    } else await shot('native-login')
    click('.server-row')
    await until(()=>q('.remote-detail .remote-group .server-heading button'),'server controls')
    if (!q('.remote-detail .agent-entry')) {
      all('.remote-detail button').find(b=>b.textContent.includes('添加 Agent')).click()
      await until(()=>q('[aria-label="添加 Codex"]'),'添加')
      click('[aria-label="添加 Codex"]')
      await until(() => q('[aria-label="关联已有应用 Codex"]'), '关联已有')
      click('[aria-label="关联已有应用 Codex"]')
      await until(() => q('.folder-picker .folder-path'), '程序目录')
      const program = '__QA_PROGRAM__'
      const folder = program.slice(0, program.lastIndexOf('/'))
      click('.folder-picker .folder-path')
      await until(() => q('.address-edit input'), '服务器路径')
      setInput('.address-edit input', folder)
      await wait(50)
      click('.address-edit button')
      await until(() => q('.folder-path')?.title === folder && !q('.folder-picker .spin'), '已进入程序目录')
      const name = program.split('/').pop()
      setInput('.folder-search input', name)
      const row = () => all('.folder-entry').find((v) => v.title === name && !v.disabled)
      await until(row, '选择程序')
      row().click()
      await until(() => q('.folder-info')?.title === program && q('.folder-picker footer .primary:enabled'), '程序选择')
      if (!window.perf) await shot('native-agents')
      click('.folder-picker footer .primary')
    } else {
      if (!window.perf) await shot('native-agents')
    }
    await until(()=> q('.remote-detail .agent-entry'),'agent registered')
    click('.settings-title .back')
    await until(()=>q('.server-row'),'device list')
    click('.nav-actions.tools button[aria-pressed=true]')
    await until(() => q('.empty h1'), 'welcome')
    if (q('.termhost,.compose-input')) throw Error('unexpected terminal on landing page')
    if (!window.perf) {
      await wait(300)
      await shot('welcome')
      if (window.composeTest) {
        document.addEventListener(
          'pointerdown',
          (event) => {
            window.pressHit = true
            void emit(
              'hit ' + event.target.className + ' via ' + (event.isTrusted ? 'WebKit' : 'synthetic DOM'),
            )
          },
          { once: true, capture: true },
        )
        await emit('press-probe')
        await wait(440)
      }
    }
    click('[data-chat]')
    await emit('waiting for terminal')
    await until(() => q('.termhost'), 'first pane')
    await emit('termhost ready')
    await until(() => !q('.opening'), 'connecting', 40000)
    // A tmux splash can precede the interactive prompt by a full routing timeout.
    const ready = async (n) =>
      until(
        () =>
          all('.xterm-rows').filter(
            (x) =>
              /for\s+agents|GPT-\d|for\s+commands/i.test(x.textContent) &&
              !/Pane\s+is\s+dead/i.test(x.textContent),
          ).length === n,
        'rendering ' + n,
        105000,
      )
    await ready(1)
    const installed = (id) => q('[data-plugin="' + id + '"]')?.dataset.installed === 'true'
    const removePlugin = async (id) => {
      q('[data-plugin="' + id + '"] .plugin-options').dispatchEvent(
        new PointerEvent('pointerdown', { bubbles: true, button: 0, pointerType: 'mouse' }),
      )
      await until(() => q('.plugin-menu .danger'), 'uninstall menu')
      click('.plugin-menu .danger')
      await until(() => q('.plugin-confirm .destructive'), 'uninstall confirmation')
      click('.plugin-confirm .destructive')
      await until(
        () => !installed(id) && q('[data-plugin="' + id + '"] .plugin-install'),
        'removed ' + id,
      )
    }
    const nameThisComputer = async () => {
      click('.tools>button:nth-child(2)')
      await until(()=>q('.station-row'),'personal computers')
      click('.station-row')
      await until(() => q('.machine-name'), 'local device in remote settings')
      click('.machine-name')
      await until(() => q('.device-editor input'), 'editable local device name')
      setInput('.device-editor input', '书房 Mac')
      await wait(90)
      click('[aria-label="保存本机名称"]')
      await until(() => q('.machine-name')?.textContent === '书房 Mac', 'saved local device name')
      click('[aria-label="返回设备管理"]')
      await until(()=>q('.server-name'),'list')
    }
    if (window.pluginsTest) {
      await nameThisComputer()
      const plugins = () => click('.tools>button:first-child')
      plugins()
      await until(() => q('[data-plugin=browser] .plugin-install:not([disabled])'), 'browser')
      if (installed('browser') || installed('terminal')) throw Error('unexpected prior grant')
      if(q('.access-head'))throw Error('unexpected grant list')
      window.qaResult = ''
      await emit('test:host')
      await until(() => q('.approval pre') || window.qaResult, 'host command approval', 20000)
      if (
        q('.approval pre')?.textContent !== 'pwd' ||
        !q('.approval').textContent.includes('__QA_NAME__')
      )
        throw Error('unexpected approval')
      await shot('host-command')
      click('.approval .primary')
      await until(() => window.qaResult === 'ok', 'host cwd', 25000)
      // Never register this SSH fixture in the user's real browser profile.
      click('[data-plugin=browser] .plugin-name')
      await until(() => q('.plugin-detail .plugin-preview[aria-disabled=true]'), 'browser preview')
      await shot('plugins')
      for (const action of ['info', 'help']) {
        window.qaResult = ''
        await emit('test:' + action)
        await until(() => window.qaResult, 'CLI response', 20000)
        if (window.qaResult !== 'ok') throw Error('CLI ' + action)
      }
      click('.settings-title .back')
      await until(() => q('[data-plugin=terminal] .plugin-install:enabled'), 'terminal installer')
      click('[data-plugin=terminal] .plugin-install')
      await until(() => installed('terminal'), 'terminal self-check')
      click('[data-plugin=terminal] .plugin-name')
      await until(() => q('[data-terminal-ready]'), 'terminal options')
      await shot('ssh')
      click('.settings-title .back')
      await until(() => installed('terminal'), 'terminal listing')
      await removePlugin('terminal')
      await emit('end')
      return
    }
    if (window.composeTest) {
      const input = () => q('.active .compose-input')
      await shot('input')
      const railButton = q('.rail-drag button')
      const buttonRect = railButton.getBoundingClientRect()
      if (q('.rail-drag button + button') || Math.abs(buttonRect.y + buttonRect.height / 2 - 16) > 1)
        throw Error('sidebar controls')
      const toggleRail = (repeat = false) =>
        document.dispatchEvent(
          new KeyboardEvent('keydown', {
            key: 'b',
            code: 'KeyB',
            metaKey: true,
            repeat,
            bubbles: true,
            cancelable: true,
          }),
        )
      toggleRail()
      await wait(55)
      toggleRail(true)
      await until(() => q('.rail-slot').offsetWidth === 0, 'fold sidebar once')
      toggleRail()
      await until(() => q('.rail-slot').offsetWidth === q('.rail').offsetWidth, 'restore sidebar')
      await wait(400)
      await emit('verified sidebar alignment and held shortcut')

      await until(input, 'desktop input', 5000)
      const type = (value) => {
        const area = input()
        Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value').set.call(area, value)
        area.dispatchEvent(new Event('input', { bubbles: true }))
      }
      const press = (key) =>
        input().dispatchEvent(new KeyboardEvent('keydown', { key, bubbles: true, cancelable: true }))
      type('检查这份笔记，整理一下今天的改动。')
      await wait(100)
      const area = input()
      const screen = q('.active .xterm-screen')
      const original = screen.style.width
      let changes = 0,
        started = false,
        ended = false,
        resized = false
      let changedOnce = false,
        lastWidth = original
      const check = () => {
        if (area !== input() && !changedOnce) {
          changedOnce = true
          void emit(
            'input replaced afterEnd=' +
              ended +
              ' width=' +
              screen.style.width +
              ' expected=' +
              original,
          )
        }
        if (!ended && screen.style.width !== lastWidth) {
          lastWidth = screen.style.width
          changes++
        }
      }
      const observer = new MutationObserver(check)
      observer.observe(q('.active .screen'), {
        subtree: true,
        childList: true,
        attributes: true,
        attributeFilter: ['style'],
      })
      const rect = (s) => q(s).getBoundingClientRect()
      const anchor = rect('.board').bottom - rect('.compose-shell').bottom
      const top = rect('.termhost').top
      const initialAccess = q('.active .permission-button span').textContent
      const audit = { samples: 0, edge: 0, input: 0, top: 0, divider: 0, accessChanges: 0 }
      const inspectFrame = () => {
        if (ended || !started || !q('.compose-shell')) return
        const b = rect('.board'),
          p = rect('.pane.active')
        audit.samples++
        if (q('.active .permission-button span')?.textContent !== initialAccess) audit.accessChanges++
        audit.edge = Math.max(audit.edge, Math.abs(b.right - p.right), Math.abs(b.bottom - p.bottom))
        audit.input = Math.max(audit.input, Math.abs(b.bottom - rect('.compose-shell').bottom - anchor))
        audit.top = Math.max(audit.top, Math.abs(rect('.termhost').top - top))
      }
      const checkFooter = () => {
        if (!q('.compose-shell')) {
          frame = requestAnimationFrame(checkFooter)
          return
        }
        const cut = Math.min(rect('.active .xterm').bottom, rect('.compose-shell').top)
        if (visibleDivider(q('.active .xterm'), cut)) audit.divider++
        frame = requestAnimationFrame(checkFooter)
      }
      let frame = requestAnimationFrame(checkFooter)
      const layoutProbe = new ResizeObserver(inspectFrame)
      layoutProbe.observe(q('.board'))
      const initialWidth = innerWidth
      const onResize = () => {
        if (innerWidth < initialWidth - 50) resized = true
      }
      window.addEventListener('resize', onResize)
      window.addEventListener(
        'panetide:resize-start',
        () => {
          started = true
        },
        { once: true },
      )
      window.addEventListener(
        'panetide:resize-end',
        () => {
          ended = true
        },
        { once: true },
      )
      await emit('resize-probe')
      await until(() => ended, 'AppKit resize end', 7000)
      await until(() => screen.style.width !== original, 'terminal fit on release')
      await wait(600)
      observer.disconnect()
      cancelAnimationFrame(frame)
      layoutProbe.disconnect()
      await emit('AppKit alignment (CSS px) ' + JSON.stringify(audit))
      if (!audit.samples || audit.edge >= 1 || audit.input >= 1 || audit.top >= 1)
        throw Error('window alignment')
      window.removeEventListener('resize', onResize)
      await emit('resize begin=' + started + ' resized=' + resized + ' live widths=' + changes)
      if (
        !started ||
        !resized ||
        audit.divider ||
        audit.accessChanges ||
        changes !== 1 ||
        changedOnce ||
        area !== input() ||
        !area.value.includes('这份笔记')
      )
        throw Error('resize instability')
      const y = input().getBoundingClientRect().y
      const marker = () => /\[\d+\/\d+\]/.test(q('.active .xterm-rows').textContent)
      click('.permission-button')
      await until(() => q('.permissions[aria-busy="false"]'), 'permissions before scrolling')
      q('.active .termhost').dispatchEvent(
        new WheelEvent('wheel', { deltaMode: 1, deltaY: -1, bubbles: true, cancelable: true }),
      )
      await until(() => q('.history-scroll') || marker(), 'local terminal history')
      if (marker()) throw Error('unexpected copy mode in local scroll')
      if (q('.permissions') || q('.permission-button').getAttribute('aria-expanded') !== 'false')
        throw Error('permission menu survived transcript wheel')
      const local = q('.history-scroll')
      await until(
        () => local.scrollTop + local.clientHeight < local.scrollHeight,
        'smooth scroll offset',
      )
      await emit(
        'local history px=' +
          (local.scrollHeight - local.clientHeight - local.scrollTop) +
          ' pages=' +
          all('.history-lines').length,
      )
      await wait(250)
      if (!input() || input().getBoundingClientRect().y !== y || !input().value.includes('这份笔记'))
        throw Error('composer moved during scroll')
      const clip = parseFloat(q('.active .xterm').style.maxHeight)
      if (!Number.isFinite(clip) || clip > 300 || q('.active .xterm').clientHeight > clip + 1)
        throw Error('visible duplicate native input')
      if (
        all('.active .xterm-scrollable-element > .scrollbar').some((el) => el.getClientRects().length) ||
        getComputedStyle(local).overflowY !== 'auto' ||
        local.scrollHeight <= local.clientHeight ||
        local.clientWidth < q('.active .xterm-screen').offsetWidth
      )
        throw Error('review scrollbar missing or overlapping terminal text')
      await shot('scrollback')
      press('Escape')
      await until(
        () => !q('.history-scroll') && !marker() && input() && !input().readOnly,
        'live TUI after scroll',
      )
      await emit('verified one-line scrollback and pinned draft')
      if (
        !['只读', '请求批准', '帮我批准', '完全访问'].includes(q('.permission-button span')?.textContent)
      )
        throw Error('missing initial access')
      click('.model-trigger')
      await until(() => q('.effort-slider'), 'native models', 12000)
      await shot('efforts')
      click('.model-name')
      await shot('models')
      click('.model-option[aria-pressed=true]')
      await until(() => q('.effort-slider'), 'return to current model')
      click('[data-speed="fast"]')
      await until(() => q('.tier-on'), 'toggle session speed')
      await emit('fast enabled for QA thread')
      await until(() => q('[data-speed="standard"]'), 'fast mode on, picker still open')
      click('[data-speed="standard"]')
      await until(() => input() && !q('.tier-on'), 'return to standard speed')
      click('.permission-button')
      await until(() => q('.composer-choices.permissions [data-unrestricted]'), 'native permissions')
      if (q('.permissions button b').textContent !== '只读') throw Error('read only order')
      await shot('permissions')
      if (q('.model-anchor')) throw Error('model picker leaked onto permission list')
      q('.pane-bar').dispatchEvent(
        new PointerEvent('pointerdown', { bubbles: true, button: 0, isPrimary: true }),
      )
      await until(() => !q('.permissions') && !input()?.readOnly, 'dismiss outside')
      click('.permission-button')
      await until(
        () => q('.permissions[aria-busy="false"] [data-unrestricted]'),
        'live permission choices',
      )
      click('.permissions [data-unrestricted]')
      await until(() => q('.access-confirm [data-cancel]'), 'inline access warning', 6000)
      await shot('access-confirm')
      click('.access-confirm [data-cancel]')
      await until(() => !q('.access-confirm'), 'cancel access')
      if (q('.permissions')) click('.compose-send')
      await until(() => input() && !input().readOnly, 'permissions restored')
      if (input().value !== '检查这份笔记，整理一下今天的改动。') throw Error('draft lost')
      type('')
      await wait(60)
      press('/')
      await until(() => q('.composer-choices.slash'), 'live slash commands')
      if (q('.model-anchor')) throw Error('model picker leaked onto slash list')
      await shot('commands')
      click('.compose-send')
      await until(() => input() && !input().readOnly, 'commands restored')
      const chat = q('.pane.active').dataset.id
      const bytes = Uint8Array.from(
        atob(
          'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=',
        ),
        (c) => c.charCodeAt(0),
      )
      const file = 'panetide-qa.png'
      const remote = await window.__TAURI_INTERNALS__.invoke('upload_attachment', bytes.buffer, {
        headers: {
          'x-panetide-server':'00000000-0000-0000-0000-000000000000',
          'x-chat': chat,
          'x-filename': btoa(file),
          'x-channel': q('.compose-bar [type=file]').dataset.channel,
          'x-upload': crypto.randomUUID(),
          'x-length': String(bytes.length),
          'x-offset': '0',
        },
      })
      if (!remote.includes('/tmp/uploads/' + chat + '/') || !remote.endsWith('/' + file))
        throw Error('bad attachment')
      await emit('attachment uploaded')
      // Only stage a sample, never submit a model request.
      const dt = new DataTransfer()
      dt.items.add(new File([bytes], file, { type: 'image/png' }))
      dt.items.add(new File(['sample'], '设计说明.md', { type: 'text/markdown' }))
      const control = q('.compose-bar [type=file]')
      control.files = dt.files
      control.dispatchEvent(new Event('change', { bubbles: true }))
      type('帮我检查附件里的设计方案')
      await until(() => all('.composer-file').length === 2, 'attachment chips')
      await shot('attachments')
      click('.tools>button:nth-child(3)')
      await until(() => q('.surface-tabs'), 'appearance')
      await shot('appearance')
      setInput('[aria-label=窗口不透明度]', '83')
      await until(() => q('[data-field=windowOpacity] output').value === '83%', 'window opacity')
      await shot('window-opacity')
      setInput('[aria-label=窗口不透明度]', '100')
      click('.surface-tabs button:nth-child(3)')
      await until(() => document.documentElement.dataset.surface === 'glass', 'material')
      await shot('material')
      click('.tools>button:nth-child(3)')
      await until(() => !q('.settings'), 'return to glass workspace')
      await shot('glass-chat')
      await emit('end')
      return
    }
    if (window.switchTest) {
      const first = q('.active .xterm')
      const id = q('.pane.active').dataset.id
      const count = all('[data-chat]').length
      key('n')
      await until(() => q('.pane.active .new-chat textarea:enabled'), 'empty draft')
      if (all('[data-chat]').length !== count || all('.termhost').length !== 1)
        throw Error('new draft started a process or created a record')
      if (!first.closest('.retained-terminal')) throw new Error('lost first terminal')
      click('[data-chat="' + id + '"]')
      await until(() => q('.active .xterm') === first, 'same terminal after return')
      if (q('.opening')) throw new Error('unexpected SSH reconnect')
      await shot('native-return')
      await emit('end')
      return
    }
    if (window.perf) {
      const split = async (index, bottom, n) => {
        q('.pane:nth-child(' + index + ') textarea').focus()
        q('.pane:nth-child(' + index + ')').dispatchEvent(
          new PointerEvent('pointerdown', { bubbles: true, button: 0 }),
        )
        await wait(120)
        await splitFromMenu(bottom)
        await until(() => all('.pane').length === n, 'pane ' + n)
        await until(() => !q('.opening'), 'attaching ' + n, 36000)
      }
      const check = async (n) => {
        await ready(n)
        await measure(n)
        await emit('native desktop inputs ' + all('.compose-input').length + '/' + n)
        if (n === 9) {
          const compact = all('.pane').find((el) => el.clientWidth < 300)
          if (compact)
            await emit(
              'compact status: ' +
                Array.from(compact.querySelectorAll('.xterm-rows>div'))
                  .map((r) => r.textContent)
                  .filter((s) => s.includes('GPT-'))
                  .join(' | ')
                  .slice(0, 60),
            )
          const narrow = all('.pane').find((el) => !el.querySelector('.compose-input'))
          if (narrow)
            await emit('compact footer: ' + narrow.querySelector('.xterm-rows').innerText.slice(-160))
          await until(() => all('.compose-input').length === n, 'desktop inputs on compact panes', 5000)
        }
      }
      await check(1)
      await split(1, false, 2)
      await split(1, true, 3)
      await split(3, true, 4)
      await check(4)
      await split(3, false, 5)
      await split(5, false, 6)
      await split(2, true, 7)
      await split(4, true, 8)
      await split(7, true, 9)
      await check(9)
      // Exercise the application's own pointer listeners without moving the
      // user's cursor. Synthetic pointer ids cannot claim OS pointer capture.
      const sash = all('.sash.x').at(-1)
      const rect = sash.getBoundingClientRect()
      const first = q('.pane')
      const original = first.clientWidth
      let narrowest = original
      const pointer = (name, dx = 0) =>
        sash.dispatchEvent(
          new PointerEvent(name, {
            button: 0,
            buttons: name === 'pointerup' ? 0 : 1,
            clientX: rect.x + dx,
            clientY: rect.y + 65,
            isPrimary: true,
            pointerType: 'mouse',
            pointerId: 103,
            bubbles: true,
            cancelable: true,
          }),
        )
      // A separate opt-in long run can inspect every visible row. Keep
      // those layout reads out of the ordinary footprint workload.
      const audit = { samples: 0, empty: 0, dividers: 0, held: 0 }
      const grids = all('.pane .xterm')
      const inspectGrid = (grid) => {
        audit.samples++
        const carry = grid.querySelector(':scope > .last-rows')
        if (carry) audit.held++
        if (
          !grid.clientHeight ||
          (carry && (!carry.textContent.trim() || getComputedStyle(carry).visibility !== 'visible'))
        )
          audit.empty++
        if (visibleDivider(grid, grid.getBoundingClientRect().bottom)) audit.dividers++
      }
      const editors = all('.pane .compose-input')
      const stamps = []
      const frame = () => new Promise((resolve) => requestAnimationFrame(resolve))
      sash.setPointerCapture = () => {}
      pointer('pointerdown')
      // Occluded WebKit timers may be throttled to 1 Hz. Exercise layout
      // without reporting those synthetic ticks as foreground performance.
      const frames = document.hidden ? 16 : window.audit ? 780 : 120
      let occluded = document.hidden
      for (let i = 0; i < frames; i++) {
        occluded ||= document.hidden
        pointer('pointermove', -55 + 55 * Math.cos((i * Math.PI) / 18))
        stamps.push(await frame())
        narrowest = Math.min(narrowest, first.clientWidth)
        if (window.audit) grids.forEach(inspectGrid)
        if (i === Math.floor(frames * 0.55)) await emit('measure-drag')
      }
      pointer('pointerup')
      delete sash.setPointerCapture
      if (narrowest >= original - 30 || document.body.classList.contains('resizing'))
        throw Error('drag missed')
      const gaps = stamps
        .slice(1)
        .map((v, i) => v - stamps[i])
        .sort((a, b) => a - b)
      const cadence = occluded
        ? 'occluded'
        : 'p50=' + gaps[Math.floor(gaps.length / 2)] + ' p95=' + gaps[Math.floor(gaps.length * 0.95)]
      await emit(
        'native drag samples=' + gaps.length + ' ' + cadence + ' width=' + original + ' to ' + narrowest,
      )
      await measure('settled')
      await until(() => all('.compose-input').length === 9, '9 composers after drag')
      const lost = editors.filter((el) => !el.isConnected).length
      await emit('native drag replaced editors=' + lost)
      if (window.audit) {
        await emit('drag audit ' + JSON.stringify(audit))
        if (occluded || audit.samples !== 780 * 9 || audit.empty || audit.dividers)
          throw Error('incomplete or unstable drag audit')
      }
      if (lost) throw Error('desktop input replaced during live drag')
      // takeSnapshot itself allocates WebKit surfaces. Run it after footprint.
      await shot('native-9-panes')
      await emit('end')
      return
    }
    await shot('native-first')
    await splitFromMenu()
    await until(() => all('.termhost').length === 2, 'split')
    await until(() => !q('.opening'), 'split open', 40000)
    await ready(2)
    await shot('native-dual')
    const liveNodes = all('.pane .xterm')
    const originalWidths = all('.pane').map((p) => p.clientWidth)
    document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Meta', metaKey: true, bubbles: true }))
    await until(() => q('.rail[data-hints]'), 'command hints')
    await shot('native-hints')
    document.dispatchEvent(new KeyboardEvent('keyup', { key: 'Meta', bubbles: true }))
    key('Enter')
    await until(() => q('.board.zooming'), 'focus mode')
    await shot('native-focus')
    click('.active [aria-label="还原分屏"]')
    await until(
      () => !q('.board.zooming') && all('.pane').every((p, i) => p.clientWidth === originalWidths[i]),
      'restore original board',
    )
    if (!liveNodes.every((el) => el.isConnected)) throw Error('terminal replaced after zoom')
    await emit('zoom restored both live terminals and command hints')
    await emit(
      'drawing: ' +
        all('.xterm-rows')
          .map((node) => node.textContent.includes('Codex'))
          .join(','),
    )
    await emit(
      'state: ' +
        all('.term-message')
          .map((x) => x.textContent)
          .join(','),
    )
    if (q('.term-message')) throw new Error('Connection failure')
    const nav = (n) => click('.tools>button:nth-child(' + n + ')')
    nav(3)
    await shot('native-appearance')
    click('.themes button:nth-child(4)')
    await shot('native-gpt')
    click('.themes button:nth-child(1)')
    await nameThisComputer()
    await shot('native-remote')
    click('.server-name')
    await until(() => q('.remote-detail .test-result .passed, .remote-detail .test-result .danger'), 'environment selfcheck')
    await shot('native-diagnosis')
    click('.profile-nav button')
    await shot('native-device')
    nav(1)
    await shot('native-plugins')
    click('[data-plugin="terminal"] .plugin-install')
    await until(() => installed('terminal'), 'terminal self-check')
    click('[data-plugin=terminal] .plugin-name')
    await until(() => q('[data-terminal-ready]'), 'terminal check')
    await shot('native-detail')
    click('.settings-title .back')
    await until(() => installed('terminal'), 'terminal listing')
    await removePlugin('terminal')
    await shot('native-removed')
    await emit('end')
  } catch (e) {
    await emit('error ' + e.message)
    await shot('native-failure')
    await emit('fail:' + e.message)
  }
})()
