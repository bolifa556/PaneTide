const q = (id) => document.getElementById(id)
const [tab] = await chrome.tabs.query({ currentWindow: true, active: true })
let site
try {
  const u = new URL(tab.url)
  if (
    !tab.incognito &&
    (u.protocol === 'https:' || (u.protocol === 'http:' && u.hostname === '127.0.0.1'))
  )
    site = u
} catch {}
let state,
  granted = false
const params = site && { origins: [site.protocol + '//' + site.hostname + '/*'] }
function error(e) {
  q('error').textContent = e.message || '连接未完成，请检查 PaneTide。'
  q('error').hidden = false
}
async function update(type = 'status') {
  q('error').hidden = true
  state = await chrome.runtime.sendMessage({ type, id: tab.id })
  if (state.error) {
    error(state)
    return
  }
  if (params) granted = await chrome.permissions.contains(params)
  q('site').textContent = site?.host || '选择一个网页'
  q('status').textContent = state.connected ? '已连接' : state.connecting ? '连接中' : '未连接'
  q('status').dataset.connected = String(state.connected)
  q('note').textContent = state.paused
    ? '请先在网页中完成验证，继续后重新读取页面。'
    : state.shared
      ? '这个标签页已共享，随时可以停止。'
      : !state.connected
        ? '在本机打开 PaneTide 并安装浏览器控制。'
        : site
          ? '共享后，Codex 可读取、浏览和填写此网页。'
          : '请切换到要共享的 HTTPS 网页。'
  q('main').textContent = !state.connected
    ? '连接 PaneTide'
    : state.paused
      ? '已处理，继续'
      : state.shared
        ? '停止共享'
        : '共享当前标签页'
  q('main').disabled = state.connecting || (state.connected && !site && !state.shared)
  q('stop').hidden = !state.paused
  q('disconnect').hidden = !state.linked
  q('scope').hidden = !params || !state.connected
  q('grant').textContent = granted ? '撤销' : '允许'
}
async function act(op) {
  await update(op)
  for (let i = 0; i < 24 && state?.connecting; i++) {
    await new Promise((resolve) => setTimeout(resolve, i < 3 ? 65 : 220))
    await update()
  }
}
q('main').onclick = () => {
  const op = !state.connected ? 'connect' : state.paused ? 'resume' : state.shared ? 'stop' : 'share'
  return act(op).catch(error)
}
q('grant').onclick = async () => {
  try {
    if (granted) {
      await chrome.permissions.remove(params)
      await update('stop')
    } else if (await chrome.permissions.request(params)) await update()
  } catch (e) {
    error(e)
  }
}
q('stop').onclick = () => update('stop').catch(error)
q('disconnect').onclick = () => update('unlink').catch(error)
await act('open').catch(error)
