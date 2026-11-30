// 只用于「用户在面板点了批准」之后拉起守护。
// 普通命令不经过这里，避免每个命令都触发 App 原生确认。
import fs from 'node:fs'
import net from 'node:net'

const BRIDGE = '/var/lib/dsh-app/phone/bridge.json'

export function phoneShell (command, { timeoutMs = 60000, signal } = {}) {
  return new Promise((resolve, reject) => {
    let cfg
    try { cfg = JSON.parse(fs.readFileSync(BRIDGE, 'utf8')) } catch {
      reject(new Error('读不到手机桥配置'))
      return
    }
    const target = cfg.tcpPort
      ? { host: '127.0.0.1', port: cfg.tcpPort }
      : { path: `\0${cfg.abstract}` }
    const sock = net.connect(target)
    let buffer = ''
    let settled = false
    const finish = (fn, value) => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      signal?.removeEventListener('abort', aborted)
      try { sock.destroy() } catch {}
      fn(value)
    }
    const aborted = () => finish(reject, new Error('已取消'))
    const timer = setTimeout(() => finish(reject, new Error('手机桥超时（可能还没确认）')), timeoutMs)
    const send = (value) => { try { sock.write(JSON.stringify(value) + '\n') } catch {} }
    sock.on('connect', () => {
      send({ dshPhone: 1, token: String(cfg.token || '') })
      send({
        jsonrpc: '2.0', id: 1, method: 'initialize',
        params: {
          protocolVersion: '2024-11-05', capabilities: {},
          clientInfo: { name: 'local-shizuku-bridge', version: '1' },
        },
      })
    })
    sock.on('data', (chunk) => {
      buffer += chunk.toString()
      let end
      while ((end = buffer.indexOf('\n')) >= 0) {
        const line = buffer.slice(0, end)
        buffer = buffer.slice(end + 1)
        let message
        try { message = JSON.parse(line) } catch { continue }
        if (message.id === 1) {
          send({ jsonrpc: '2.0', method: 'notifications/initialized' })
          send({
            jsonrpc: '2.0', id: 2, method: 'tools/call',
            params: { name: 'android_shell', arguments: { command, timeout_ms: 60000 } },
          })
        } else if (message.id === 2) {
          const text = (message.result?.content || []).map((item) => item.text || '').join('\n').trim()
          if (message.result?.isError) finish(resolve, { ok: false, text: text || '手机桥拒绝了启动命令' })
          else finish(resolve, { ok: true, text })
        }
      }
    })
    sock.on('error', (error) => finish(reject, new Error(String(error?.code || error?.message || '手机桥连接失败'))))
    signal?.addEventListener('abort', aborted, { once: true })
  })
}
