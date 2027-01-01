import { Channel, invoke } from '@tauri-apps/api/core'
import { Peer, type DataConnection } from 'peerjs'
import type { DirectPlan } from './useStations'

// Only an enabled network plugin or an explicit direct request loads this
// module. Supplying our own ICE list prevents the PeerJS default TURN fallback.
const stunOnly: RTCConfiguration = {
  iceServers: [{ urls: 'stun:stun.cloudflare.com:3478' }, { urls: 'stun:stun.l.google.com:19302' }],
}
type Entry = { stop: () => void; active: boolean }
const links = new Map<string, Entry>()
let wanted = new Map<string, DirectPlan>()

function connect(plan: DirectPlan) {
  const { key, mailbox, invitation, dial } = plan
  let peer: Peer | undefined, connection: DataConnection | undefined
  let timer = 0,
    attempt = 0,
    finished = false
  const cleanup = () => {
    clearTimeout(timer)
    const old = peer
    peer = undefined
    connection = undefined
    old?.destroy()
  }
  const entry: Entry = {
    active: false,
    stop() {
      finished = true
      cleanup()
      links.delete(key)
    },
  }
  links.set(key, entry)
  const retry = () => {
    if (finished) return
    if (!wanted.has(key)) {
      entry.stop()
      return
    }
    entry.active = false
    cleanup()
    const interval = Math.min(invitation ? 8000 : 60000, 1200 * Math.pow(2, Math.min(attempt++, 6)))
    timer = window.setTimeout(start, interval + Math.random() * 400)
  }
  const offer = (owner: Peer, target: string, reverse = false) =>
    owner.connect(target, {
      label: 'ptd1',
      serialization: 'raw',
      reliable: true,
      metadata: plan.automatic ? { reverse } : undefined,
    })
  const bind = (conn: DataConnection, owner: Peer) => {
    if (owner !== peer || connection || conn.serialization !== 'raw' || conn.label !== 'ptd1') {
      conn.close()
      return
    }
    connection = conn
    clearTimeout(timer)
    // A stalled ICE negotiation can retry in the other direction on the
    // same signaling socket. Never change the authenticated pairing roles.
    if (!dial && plan.automatic && conn.metadata?.reverse === false) {
      timer = window.setTimeout(() => {
        if (connection !== conn || entry.active || peer !== owner) return
        connection = undefined
        conn.close()
        try {
          bind(offer(owner, conn.peer, true), owner)
        } catch {
          retry()
        }
      }, 8000)
    } else timer = window.setTimeout(retry, 20000)
    const id = crypto.randomUUID()
    let closed = false,
      bytes = 0
    let opening: Promise<void> | undefined
    let queue = Promise.resolve()
    const close = () => {
      if (closed) return
      closed = true
      if (opening)
        void opening
          .then(
            () => invoke('rtc_close', { id }),
            () => {},
          )
          .catch(() => {})
      if (connection === conn) retry()
    }
    conn.on('close', close)
    conn.on('error', close)
    conn.on('open', () => {
      if (closed || peer !== owner || connection !== conn) return
      clearTimeout(timer)
      entry.active = true
      const data = new Channel<ArrayBuffer>()
      data.onmessage = (chunk) => {
        if (closed) return
        if (!chunk?.byteLength || !conn.open || conn.dataChannel.bufferedAmount > 2 * 1024 * 1024) {
          close()
          return
        }
        try {
          conn.send(chunk)
        } catch {
          close()
        }
      }
      opening = invoke<void>('rtc_open', { id, key, data })
      void opening.catch(close)
      // No signaling socket is needed while the DataChannel is healthy.
      timer = window.setTimeout(() => {
        if (peer === owner && !owner.disconnected) owner.disconnect()
      }, 1500)
    })
    conn.on('data', (chunk: unknown) => {
      if (closed) return
      if (
        !(chunk instanceof ArrayBuffer) ||
        !chunk.byteLength ||
        chunk.byteLength > 16384 ||
        (bytes += chunk.byteLength) > 2 * 1024 * 1024
      ) {
        close()
        return
      }
      queue = queue
        .then(async () => {
          await opening
          if (!closed)
            await invoke('rtc_data', new Uint8Array(chunk), { headers: { 'x-panetide-stream': id } })
          bytes -= chunk.byteLength
        })
        .catch(close)
    })
  }
  function start() {
    if (finished || !wanted.has(key)) return
    try {
      const owner = new Peer(dial ? 'pt-client-' + crypto.randomUUID() : mailbox, {
        host: '0.peerjs.com',
        port: 443,
        secure: true,
        path: '/',
        config: stunOnly,
        debug: 0,
      })
      peer = owner
      owner.on('call', (call) => call.close())
      owner.on('error', (error) => {
        // A candidate can arrive before the answer. Keep the signaling
        // socket available for a reverse offer until the handshake deadline.
        if (plan.automatic && connection && error.type === 'webrtc') return
        if (peer === owner && !entry.active) retry()
      })
      owner.on('disconnected', () => {
        if (peer === owner && !entry.active) retry()
      })
      owner.on('connection', (conn) => {
        if (dial) {
          if (
            !plan.automatic ||
            peer !== owner ||
            entry.active ||
            !connection ||
            conn.peer !== mailbox ||
            conn.metadata?.reverse !== true ||
            conn.label !== 'ptd1' ||
            conn.serialization !== 'raw'
          ) {
            conn.close()
            return
          }
          const old = connection
          connection = undefined
          old.close()
        }
        bind(conn, owner)
      })
      owner.on('open', () => {
        if (peer !== owner) return
        if (dial) bind(offer(owner, mailbox), owner)
        else clearTimeout(timer)
      })
      timer = window.setTimeout(retry, 16000)
    } catch {
      retry()
    }
  }
  timer = window.setTimeout(start, invitation && !plan.automatic ? 10 : 2800)
}

// Recreate pending ICE candidates after a route change. Healthy streams
// remain attached until the transport reports that they are closed.
export function refreshNetwork() {
  for (const entry of links.values()) if (!entry.active) entry.stop()
  reconcile([...wanted.values()])
}

export function reconcile(plans: DirectPlan[]) {
  wanted = new Map(plans.map((p) => [p.key, p]))
  // The pending plan goes away once both sides confirm. Its active stream
  // belongs to the Rust connection and closes when the device is unlinked.
  for (const [key, item] of links) if (!wanted.has(key) && !item.active) item.stop()
  for (const plan of plans) if (!links.has(plan.key)) connect(plan)
}
