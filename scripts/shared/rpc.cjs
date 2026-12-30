// A short-lived stdio bridge for the vendor CLI's account and project APIs.
const { execFileSync } = require('node:child_process')
const { createInterface } = require('node:readline')
const WebSocket = require('ws')
const socketPath =
  process.argv[3] ||
  JSON.parse(execFileSync(process.argv[2], ['app-server', 'daemon', 'start'], { timeout: 16000 }))
    .socketPath
const ws = new WebSocket('ws+unix:' + socketPath + ':/', {
  handshakeTimeout: 5000,
  perMessageDeflate: false,
})
ws.on('message', (data) => process.stdout.write(data.toString() + '\n'))
ws.on('open', () => {
  const input = createInterface({ input: process.stdin })
  input.on('line', (line) => {
    if (ws.readyState === 1) ws.send(line)
  })
  input.on('close', () => {
    ws.close()
    setTimeout(() => ws.terminate(), 350).unref()
  })
})
ws.on('close', () => process.exit())
ws.on('error', () => process.exit(1))
