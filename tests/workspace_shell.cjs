const fs = require('node:fs'),
  path = require('node:path'),
  os = require('node:os')
const assert = require('node:assert/strict')
const shell = require('../src-tauri/src/workspace-shell.cjs')
const cwd = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'pt-shell-')))
const timeout = setTimeout(() => {
  console.error('No PTY exit')
  process.exit(1)
}, 10000)
let data = ''
const send = shell(
  { cwd, config: { 'shell_environment_policy.set.PANETIDE_CHAT': 'isolated-test' } },
  (event, p) => {
    if (event === 'shellData') data += Buffer.from(p.text, 'base64').toString()
    if (event === 'shellExit') {
      clearTimeout(timeout)
      fs.rmdirSync(cwd)
      assert(data.includes(cwd) && data.includes('isolated-test') && data.includes('40 124'), data)
      console.log('PASS native host PTY, cwd, scoped context and resize')
    }
  },
)
send({ action: 'start', rows: 28, cols: 90 })
send({ action: 'resize', rows: 40, cols: 124 })
send({ action: 'input', text: 'pwd; echo "$PANETIDE_CHAT"; stty size; exit\r' })
