;(async () => {
  // WKWebView pauses the animation clock when the test window is covered.
  const frame = window.requestAnimationFrame.bind(window)
  const cancel = window.cancelAnimationFrame.bind(window)
  window.requestAnimationFrame = (fn) =>
    document.hidden ? -setTimeout(() => fn(performance.now()), 18) : frame(fn)
  window.cancelAnimationFrame = (id) => (id < 0 ? clearTimeout(-id) : cancel(id))
  const q = (s) => document.querySelector(s)
  const wait = (n) => new Promise((r) => setTimeout(r, n))
  const emit = (payload) =>
    window.__TAURI_INTERNALS__.invoke('plugin:event|emit', { event: 'panetide-offline', payload })
  const until = async (condition, label, attempts = 18) => {
    for (let n = 0; n < attempts; n++) {
      if (condition()) return
      await wait(70)
    }
    throw new Error(label + ' ' + (q('.toast')?.textContent || q('[role=alert]')?.textContent || ''))
  }
  const click = async (s) => {
    await until(() => q(s) && !q(s).disabled, s)
    q(s).click()
  }
  const snap = async (name) => {
    await wait(360)
    for (const a of document.getAnimations())
      if (Number.isFinite(a.effect?.getComputedTiming().endTime)) a.finish()
    await wait(100)
    await emit('shot:' + name)
    await wait(530)
  }
  try {
    await until(() => q('.welcome-local'), '本机入口')
    const storeKey = 'd:draft."qa".binary'
    const header = new TextEncoder().encode(storeKey + '\0')
    const fixture = new Uint8Array(header.length + 262144)
    fixture.set(header)
    for (let i = header.length; i < fixture.length; i++) fixture[i] = i % 251
    const call = (...args) => window.__TAURI_INTERNALS__.invoke(...args)
    await call('store_write', fixture)
    const copy = new Uint8Array(await call('store_read', { key: storeKey }))
    if (copy.length !== 262144 || !copy.every((v, i) => v === fixture[i + header.length]))
      throw Error('native binary write')
    await call('store_write', header)
    if ((await call('store_read', { key: storeKey })).byteLength) throw Error('native binary delete')
    const settings = JSON.parse(new TextDecoder().decode(await call('store_read', { key: '' })))
    if (settings['panetide.migrated'] !== '1') throw Error('storage migration incomplete')
    await emit('verified native store, binary write/read/delete and migration marker')
    await emit('WebRTC ' + typeof RTCPeerConnection)
    if (window.panetideRtcCheck) {
      const iceServers = [{ urls: 'stun:127.0.0.1:' + window.panetideRtcCheck }]
      const a = new RTCPeerConnection({ iceServers })
      const b = new RTCPeerConnection({ iceServers })
      try {
        const channel = a.createDataChannel('offline')
        const received = new Promise((resolve, reject) => {
          b.ondatachannel = ({ channel }) => {
            channel.onmessage = ({ data }) => (data === 'hello' ? resolve() : reject(Error('data')))
          }
          channel.onopen = () => channel.send('hello')
        })
        for (const [from, to] of [
          [a, b],
          [b, a],
        ]) {
          from.onicecandidate = async ({ candidate }) => {
            if (!candidate) return
            await emit('ICE ' + candidate.type)
            await until(() => to.remoteDescription, 'remote description')
            await to.addIceCandidate(candidate)
          }
        }
        await a.setLocalDescription(await a.createOffer())
        await b.setRemoteDescription(a.localDescription)
        await b.setLocalDescription(await b.createAnswer())
        await a.setRemoteDescription(b.localDescription)
        await Promise.race([
          received,
          wait(15000).then(() => {
            throw Error('RTC timeout ' + a.iceConnectionState + '/' + b.iceConnectionState)
          }),
        ])
        await emit('WebRTC local data delivered')
      } finally {
        a.close()
        b.close()
      }
    }
    if (window.testAuthPort) {
      const id = crypto.randomUUID()
      const invoke = window.__TAURI_INTERNALS__.invoke
      await invoke('reserve_server', { id })
      const target = {
        host: '127.0.0.1',
        alias: '',
        port: window.testAuthPort,
        user: 'fixture',
        passwordLogin: true,
        identity: '',
        launcher: 'auto',
        root: 'auto',
        codex: 'codex',
      }
      const probe = () =>
        invoke(
          'inspect_host',
          { target, sshPassword: 'fixture-only' },
          { headers: { 'x-panetide-server': id } },
        )
      const pending = probe().catch((e) => ({ error: String(e) }))
      for (let n = 0; n < 100 && !q('.ssh-dialog'); n++) await wait(60)
      if (!q('.ssh-dialog')) throw Error('No verification dialog ' + JSON.stringify(await pending))
      const code = q('.ssh-dialog [autocomplete=one-time-code]')
      if (!code) throw Error('Expected OTP')
      await snap('ssh-verification')
      code.value = '473829'
      q('.ssh-dialog form').requestSubmit()
      if ((await pending).direct !== false || (await probe()).direct !== false)
        throw Error('SSH verification failed')
      await invoke('close_server', { id, forget: false })
      await emit('SSH MFA verified')
    }
    await click('.welcome-local')
    await until(() => q('.machine-detail .agent-line'), '本机 Agent 列表')
    const newChat = async (name) => {
      const trigger = q('.choose-agent')
      trigger.dispatchEvent(
        new PointerEvent('pointerdown', {
          bubbles: true,
          cancelable: true,
          button: 0,
          pointerType: 'mouse',
        }),
      )
      await until(() => q('.agent-options [role=group]'), 'Agent 菜单')
      const entry = [...document.querySelectorAll('.agent-options [role=group] [role=menuitem]')].find(
        (el) => el.textContent.includes(name),
      )
      if (!entry) throw Error('缺少 ' + name)
      entry.click()
    }
    if (window.qaStudio) {
      await click('.tools>button:nth-child(2)')
      await newChat('Qoder')
      await until(() => q('.new-chat textarea:enabled'), '新对话')
      const large = '第一个实验和第二个实验\n'.repeat(110)
      const paste = new Event('paste', { bubbles: true, cancelable: true })
      Object.defineProperty(paste, 'clipboardData', { value: { files: [], getData: () => large } })
      const entry = q('.new-chat textarea')
      entry.focus()
      entry.dispatchEvent(paste)
      await until(() => q('.pt-paste'), '长文本卡片')
      await click('.pt-paste-edit')
      await until(() => entry.value === large, '原始粘贴内容')
      entry.dispatchEvent(
        new KeyboardEvent('keydown', { key: 'z', metaKey: true, bubbles: true, cancelable: true }),
      )
      await until(() => q('.pt-paste') && !entry.value, '原生输入撤销')
      await click('.new-chat .thread-send')
      await until(() => q('.thread-main article table'), 'ACP 表格', 85)
      const marker = q('.pane-bar .agent-stamp')
      if (
        !marker?.getAttribute('aria-label')?.includes('Qoder CN') ||
        marker.getBoundingClientRect().bottom > q('.pane-bar').getBoundingClientRect().bottom
      )
        throw Error('Agent 标识')
      await until(() => q('.pt-meter')?.getAttribute('aria-valuenow') === '45', '上下文比例')
      if (!q('.pt-meter').getAttribute('aria-valuetext').includes('剩余 55%'))
        throw Error('上下文剩余比例')
      await until(
        () =>
          q('.thread-main .permission-button') &&
          q('.thread-main .model-trigger')?.textContent.includes('Test Model'),
        'ACP 配置栏',
      )
      await emit('verified native ACP context usage, controls and agent placement')
      if (!q('.pt-user .pt-paste')) throw Error('长消息未保留')
      await click('.pt-path')
      await until(() => q('.pt-link-error'), '本机路径错误提示')
      if (!q('.pt-link-error').textContent.includes('不存在'))
        throw Error('本机来源 ' + q('.pt-link-error').textContent)
      await emit('verified native local binding, missing document, fold, undo and shared ACP layout')
      await snap('native-studio')
      await emit('ok')
      return
    }
    await snap('desktop-device')
    if (window.qaSettings) {
      await click('.settings-title .back')
      await until(() => q('.network-settings [role=switch]'), '网络设置')
      if (q('.settings-title .back')) throw Error('设备管理首页')
      await snap('desktop-network')
      await click('.tools>button:nth-child(3)')
      await until(() => q('.theme-preview'), '外观预览')
      if (q('.settings-title .back')) throw Error('外观首页')
      for (const button of document.querySelectorAll('.themes button')) {
        button.click()
        await until(() => button.getAttribute('aria-pressed') === 'true', '切换主题')
        await snap('appearance-' + document.documentElement.dataset.theme)
        if (
          getComputedStyle(button.querySelector('.thumbnail')).outlineStyle === 'none' ||
          [...document.querySelectorAll('.themes button[aria-pressed=false] .thumbnail')].some(
            (t) => getComputedStyle(t).outlineStyle !== 'none',
          )
        )
          throw Error('主题选择描边')
      }
      await click('.settings-title .secondary')
      await click('.look-next')
      await until(() => q('.type-sample'), '代码与终端字体')
      await click('.settings-title .back')
      await until(() => q('.theme-preview'), '返回外观')
      await click('.tools>button:nth-child(2)')
      await click('.station-row.welcome-local')
      await until(() => q('.machine-detail .agent-line'), '本机程序列表')
      // The program is a disposable shell fixture under the private QA HOME.
      const row = [...document.querySelectorAll('.machine-detail .agent-entry')].find(
        (r) => r.querySelector('.program-title b')?.textContent === 'Codex',
      )
      if (!row) throw Error('Missing disposable Codex')
      const action = (label) =>
        [...row.querySelectorAll('button')].find((b) => b.textContent.trim() === label)
      row.querySelector('.agent-line').click()
      await until(() => action('退出账号'), '本机账号状态', 70)
      await snap('desktop-agent-controls')
      action('退出账号').click()
      await until(() => action('确认退出'), '退出确认')
      action('取消').click()
      await until(() => action('退出账号'), '取消后保留登录')
      action('退出账号').click()
      await until(() => action('确认退出'), '退出确认')
      action('确认退出').click()
      await until(() => action('登录账号') && row.textContent.includes('未登录'), '本机账号已退出', 80)
      await snap('desktop-agent-out')
      await emit(
        'local registered program status, logout, verification and cache invalidation via WKWebView',
      )
      row.querySelector('.agent-line').click()
      await until(() => !row.querySelector('.program-details'), '收起后释放')
    }
    if (!window.measureImages) {
      const add = [...document.querySelectorAll('.machine-detail .server-heading button')].find(
        (el) => el.textContent.trim() === '添加 Agent',
      )
      if (!add) throw Error('添加 Agent 入口')
      add.click()
      await click('.install-trigger[aria-label="添加 Codex"]')
      await until(() => q('.install-options .check-help'), '安装菜单')
      for (const [index, el] of [
        ...document.querySelectorAll('.install-options .check-help'),
      ].entries()) {
        el.focus({ preventScroll: true })
        el.dispatchEvent(new FocusEvent('focusin', { bubbles: true }))
        await until(() => q('.check-tip'), '安装说明')
        await snap('desktop-install-help-' + index)
        const tip = q('.check-tip').getBoundingClientRect()
        const menu = q('.install-options').getBoundingClientRect()
        const gap = Math.max(
          menu.left - tip.right,
          tip.left - menu.right,
          menu.top - tip.bottom,
          tip.top - menu.bottom,
        )
        if (gap < 6 || Math.min(tip.top, tip.left, innerWidth - tip.right, innerHeight - tip.bottom) < 9)
          throw Error('安装说明遮挡菜单或超出窗口')
        await emit('install tip ' + index + ' gap ' + gap)
        el.blur()
        await until(() => !q('.check-tip'), '关闭说明')
      }
      await click('.install-trigger[aria-label="添加 Codex"]')
      await click('[aria-label="返回设备详情"]')
    }
    await click('.machine-detail .agent-line')
    await until(() => q('.program-details'), 'Agent 详情')
    await snap('desktop-detail')
    await click('.machine-detail .agent-line')
    await click('.tools>button:first-child')
    await until(() => q('[data-plugin="terminal"]'), '终端控制')
    if (document.querySelectorAll('.plugin').length !== 3 || q('.settings-title .back'))
      throw Error('插件列表')
    await snap('desktop-plugins')
    await click('[aria-label="安装终端控制"]')
    await until(() => q('[data-plugin=terminal][data-installed=true]'), '本机自检')
    if (q('.plugin-detail')) throw Error('安装后不应跳转')
    await click('[aria-label="终端控制详情"]')
    await until(() => !!q('[data-terminal-ready]'), '插件本机权限')
    await until(
      () => q('[aria-label="命令执行权限"]')?.textContent.includes('仅高风险时询问'),
      '本机命令权限',
    )
    await snap('desktop-terminal')
    await emit('qa-terminal-failure')
    await until(() => q('.tool-activity .control-stop'), '控制提示')
    await until(() => q('.operation-outcome[data-result="failed"]'), '退出状态')
    await click('.operation-summary')
    await until(() => q('.operation-reason')?.textContent.includes('退出码 7'), '退出码')
    await click('.operation-summary')
    await emit('qa-terminal-stop')
    await click('.tool-activity .control-stop')
    await until(() => q('.operation-outcome[data-result="stopped"]'), '停止终端')
    await until(() => !q('.tool-activity'), '停止后收起')
    await emit('verified terminal failure, cancellation and history')
    await snap('desktop-receipts')
    if (window.qaSettings) {
      await click('.plugin-removal button')
      await until(() => q('.plugin-removal .destructive'), '卸载确认')
      await click('.plugin-removal .secondary')
      await click('.plugin-removal button')
      await click('.plugin-removal .destructive')
      await until(() => !q('.plugin-removal'), '卸载测试终端插件', 60)
      await emit('verified terminal confirmation, cancel and removal')
      await click('.profile-nav>button:first-child')
      await click('.app-uninstall button.danger')
      await until(() => q('.app-uninstall form'), '本机卸载确认')
      if (q('.app-uninstall input') || !q('.app-uninstall form').textContent.includes('保留'))
        throw Error('A disposable data directory must not permit purge')
      if (!q('.app-version button')?.disabled) throw Error('update enabled during uninstall')
      await click('.app-uninstall form button[type="button"].secondary')
      await until(() => !q('.app-uninstall form') && !q('.app-version button').disabled, '取消卸载')
      await emit('verified uninstall cannot purge nonstandard data, and cancel')
      return await emit('ok')
    }
    await click('.settings-title .back')
    await until(() => q('[data-plugin="terminal"][data-installed="true"]'), '插件已安装')
    await window.__TAURI_INTERNALS__.invoke('plugin_inventory', {
      plugin: 'terminal',
      action: 'uninstall',
    })
    await emit('local plugin installed, configured and uninstalled')
    // Exercise only the isolated QA store. No grants, browser profiles or remote logins.
    for (const plugin of ['terminal', 'browser', 'desktop']) {
      const inventory = (action) =>
        window.__TAURI_INTERNALS__.invoke('plugin_inventory', { plugin, action })
      for (let i = 0; i < 30; i++) {
        const result = await inventory('install')
        if (
          plugin === 'terminal'
            ? !result.installed[plugin]
            : !result.preparing[plugin] || result.installed[plugin]
        )
          throw Error(plugin + ' incomplete provider published')
        if (plugin !== 'terminal' && i === 0) {
          const denied = await inventory('verify').then(
            () => false,
            () => true,
          )
          if (!denied) throw Error(plugin + ' activation without permission')
        }
        const removed = await inventory('uninstall')
        if (removed.installed[plugin] || removed.preparing[plugin]) throw Error(plugin + ' left behind')
      }
      await emit(plugin + ' 30 install/uninstall cycles')
    }
    await click('.tools>button:nth-child(2)')
    await until(() => q('.network-settings [aria-label="跨网直连"]'), '网络设置')
    await snap('desktop-network')
    await click('.tools>button:nth-child(2)')
    await newChat('Qoder')
    await emit('selected test Agent ' + document.visibilityState)
    // A fresh ACP draft has no negotiated capabilities before first send.
    await until(() => q('.new-chat textarea:enabled'), 'ACP 本机草稿')
    if (!q('.thread-main input[type=file]')) {
      const editor = q('.new-chat textarea')
      Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value').set.call(
        editor,
        '检查附件能力',
      )
      editor.dispatchEvent(new Event('input', { bubbles: true }))
      await click('.new-chat .thread-send')
    }
    await until(
      () => q('.thread-main input[type=file]') && !q('.thread-main [aria-label="停止"]'),
      'ACP 附件入口',
      100,
    )
    await emit('ACP image capability available')
    const canvas = document.createElement('canvas')
    canvas.width = 760
    canvas.height = 312
    const ctx = canvas.getContext('2d')
    ctx.fillStyle = '#202139'
    ctx.fillRect(0, 0, 760, 312)
    ctx.fillStyle = '#bbb6fb'
    ctx.font = '500 42px system-ui'
    ctx.fillText('PaneTide', 48, 94)
    ctx.lineWidth = 6
    ctx.strokeStyle = '#9391ee'
    ctx.beginPath()
    for (let x = 0; x <= 760; x++) ctx.lineTo(x, 230 + Math.sin(x / 81) * 31)
    ctx.stroke()
    const payload = await new Promise((resolve) => canvas.toBlob(resolve, 'image/png'))
    await emit('fixture image ready')
    const input = q('.thread-main input[type=file]')
    const transfer = new DataTransfer()
    transfer.items.add(new File([payload], 'PaneTide.png', { type: 'image/png' }))
    input.files = transfer.files
    input.dispatchEvent(new Event('change', { bubbles: true }))
    await until(() => q('.thread-files img')?.naturalWidth > 0, '本机附件缩略图')
    await click('.thread-files img')
    await until(() => q('.image-stage img')?.naturalWidth === 760, '输入框预览')
    await click('[aria-label="关闭预览"]')
    await emit('draft preview verified')
    await click('.thread-send')
    await emit('submitted draft')
    await until(() => q('.thread-main article')?.textContent.includes('核对上传'), 'ACP 发送图片')
    await emit('received ACP reply')
    const group = q('.pt-fold button')
    if (!group?.textContent.includes('已查看 2 张图像')) throw Error('图片分组')
    group.click()
    await emit('expanded images')
    // A covered WKWebView can suspend the disclosure animation at zero
    // height. Complete that transition before measuring real intersections.
    await until(() => q('.pt-image-run'), '图片列表')
    const region = q('.pt-image-run').closest('.fold-region')
    region?.getBoundingClientRect()
    if (document.hidden) for (const animation of region?.getAnimations() || []) animation.finish()
    await until(
      () => document.querySelectorAll('.pt-image-run canvas:not([hidden])').length === 2,
      '两张缩略图',
      60,
    )
    await emit('two thumbnails ready')
    await snap('desktop-images')
    await click('.pt-image-run button')
    await until(() => q('.image-stage img')?.naturalWidth === 760, '原图')
    await click('[aria-label="下一张"]')
    await until(() => q('.image-viewer header')?.textContent.includes('2 / 2'), '原图翻页')
    await snap('desktop-preview')
    await click('[aria-label="关闭预览"]')
    await emit('verified native picker, ACP attachment, two image thumbnails and viewer')
    if (window.measureImages) {
      // Reuse the same mounted conversation. Check that no viewer URLs survive.
      const live = new Set()
      let created = 0
      const create = URL.createObjectURL.bind(URL)
      const revoke = URL.revokeObjectURL.bind(URL)
      URL.createObjectURL = (blob) => {
        const url = create(blob)
        live.add(url)
        created++
        return url
      }
      URL.revokeObjectURL = (url) => {
        live.delete(url)
        revoke(url)
      }
      for (let i = 1; i <= window.measureImages; i++) {
        await click('.pt-image-run button')
        await until(() => q('.image-stage img')?.naturalWidth === 760, '循环预览首图')
        await click('[aria-label="下一张"]')
        await until(
          () =>
            q('.image-viewer header')?.textContent.includes('2 / 2') &&
            q('.image-stage img')?.naturalWidth === 760,
          '循环预览翻页',
        )
        await click('[aria-label="关闭预览"]')
        await until(() => !q('.image-viewer') && !live.size, '循环预览未释放')
        if (i % 8 === 0) await snap('desktop-repeated-' + i)
      }
      URL.createObjectURL = create
      URL.revokeObjectURL = revoke
      if (created !== window.measureImages * 2) throw Error('预览地址数量不符 ' + created)
      await emit('released all ' + created + ' viewer URLs across ' + window.measureImages + ' cycles')
      if (window.measureImages > 24) {
        await wait(20000)
        await snap('desktop-repeated-idle')
      }
    }
    await newChat('Claude Code')
    await until(() => q('.new-chat textarea:enabled'), '本地终端草稿')
    if (q('.termhost')) throw Error('终端提前启动')
    const draft = q('.new-chat textarea')
    Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value').set.call(
      draft,
      '只在提示就绪后提交',
    )
    draft.dispatchEvent(new Event('input', { bubbles: true }))
    await click('.new-chat .thread-send')
    await wait(1000)
    await emit(
      'PTY attached ' +
        !!q('.termhost') +
        ' text ' +
        (q('.xterm-rows')?.textContent || q('.term-message')?.textContent || '').slice(0, 110),
    )
    await until(() => q('.xterm-rows')?.textContent.includes('LOCAL-PTY-READY'), 'native PTY')
    await until(() => q('.xterm-rows')?.textContent.includes('当前操作设备'), 'session CLI', 96).catch(
      (e) => {
        throw Error(String(e) + ' · ' + (q('.xterm-rows')?.textContent || '').slice(0, 380))
      },
    )
    if (q('.xterm-rows')?.textContent.includes('只在提示就绪后提交'))
      throw Error('普通终端不应自动发送到未知输入框')
    await snap('desktop-pty')
    const original = q('.xterm-screen')
    for (const phase of ['qa-park', 'qa-park', 'qa-expire']) {
      window.qaWake = false
      await emit(phase)
      for (let i = 0; i < 60 && !window.qaWake; i++) await wait(60)
      if (
        !window.qaWake ||
        q('.xterm-screen') !== original ||
        !q('.xterm-rows')?.textContent.includes('LOCAL-PTY-READY')
      )
        throw Error('local terminal was replaced on ' + phase)
    }
    await emit('same native PTY after close, reopen and forced expiry')
    await emit('ok')
  } catch (e) {
    await emit('failed step ' + String(e))
    await snap('desktop-error')
    await emit('error ' + String(e))
  }
})()
