'use strict'

const fs = require('node:fs')
const { createHash, randomUUID } = require('node:crypto')
const { Client } = require('ssh2')
const iconv = require('iconv-lite')
const { readJson, writeJson } = require('./storage')

const supportedEncodings = new Set(['utf-8', 'gbk', 'big5', 'latin1'])
const getEncoding = (name) => supportedEncodings.has(name) ? name : 'utf-8'

function createSessions({ keyFile, send, onClose, password, smoke }) {
  const sessions = new Map()
  const pendingTrust = new Map()

  function publish(session, event, payload) {
    if (session.attached) send(event, payload)
    else {
      session.buffer.push([event, payload])
      session.bufferSize += payload.data?.length || 0
      while (session.bufferSize > 256 * 1024 && session.buffer.length > 1) {
        session.bufferSize -= session.buffer.shift()[1].data?.length || 0
      }
    }
  }

  function closed(session, reason) {
    if (session.closed) return
    session.closed = true
    onClose(session.id)
    publish(session, 'term:closed', { id: session.id, reason })
    if (session.attached) sessions.delete(session.id)
    else setTimeout(() => sessions.delete(session.id), 15_000).unref()
  }

  function newSession(host, opts, conn, stream) {
    const id = randomUUID()
    const target = (host.user || 'ubuntu') + '@' + host.host + ':' + (host.port || 22)
    const session = {
      id, conn, stream, host: { id: host.id, name: host.name }, target,
      paneId: typeof opts.paneId === 'string' ? opts.paneId.slice(0, 100) : undefined,
      encoding: getEncoding(opts.encoding), buffer: [], bufferSize: 0, attached: false,
    }
    sessions.set(id, session)
    return session
  }

  function offerTrust(endpoint, fingerprint) {
    for (const [token, item] of pendingTrust) {
      if (Date.now() > item.expires || item.endpoint === endpoint) pendingTrust.delete(token)
    }
    const token = randomUUID()
    pendingTrust.set(token, { endpoint, fingerprint, expires: Date.now() + 120_000 })
    return { token, endpoint, fingerprint }
  }

  function request(conn, method, ...args) {
    return new Promise((resolve, reject) => {
      let settled = false
      const deadline = setTimeout(() => finish(new Error('SSH 通道建立超时。')), 12_000)
      const disconnected = () => finish(new Error('SSH 连接已关闭。'))
      function finish(error, stream) {
        if (settled) { stream?.destroy(); return }
        settled = true
        clearTimeout(deadline)
        conn.removeListener('close', disconnected)
        if (error) reject(error)
        else resolve(stream)
      }
      conn.once('close', disconnected)
      try { conn[method](...args, finish) } catch (error) { finish(error) }
    })
  }

  async function open(host, opts, route = [host]) {
    if (smoke) {
      const session = newSession(host, opts)
      session.fake = true
      publish(session, 'term:data', { id: session.id, data: 'smoke shell ready\r\n$ ' })
      return { id: session.id }
    }
    const trust = pendingTrust.get(opts.trustToken)
    pendingTrust.delete(opts.trustToken)
    const clients = []
    let session
    let ending = false
    let challenge
    let verificationError
    function stop(reason) {
      if (ending) return
      ending = true
      if (session) closed(session, reason)
      for (const client of [...clients].reverse()) client.destroy()
    }

    async function connect(node, socket) {
      const conn = new Client()
      const port = Number(node.port || 22)
      const endpoint = node.host.toLowerCase() + ':' + port
      const config = {
        host: node.host, port, username: node.user || 'ubuntu', sock: socket,
        readyTimeout: 9000, keepaliveInterval: 15000, keepaliveCountMax: 2,
        hostVerifier(key) {
          try {
            const fingerprint = 'SHA256:' + createHash('sha256').update(key).digest('base64').replace(/=+$/, '')
            const known = readJson(keyFile, {})
            if (Object.hasOwn(known, endpoint)) {
              if (known[endpoint] === fingerprint) return true
              throw new Error('SSH 主机指纹已变化。已阻止连接。请通过独立渠道核验 ' + endpoint + '\n服务器提供：' + fingerprint)
            }
            if (trust?.endpoint === endpoint && trust.fingerprint === fingerprint && trust.expires >= Date.now()) {
              writeJson(keyFile, { ...known, [endpoint]: fingerprint })
              return true
            }
            challenge = offerTrust(endpoint, fingerprint)
          } catch (error) {
            verificationError = error
          }
          return false
        },
      }
      if (node.key) config.privateKey = fs.readFileSync(node.key)
      else {
        const secret = password(node)
        if (secret) config.password = secret
        else if (node.opensshAlias && process.env.SSH_AUTH_SOCK) config.agent = process.env.SSH_AUTH_SOCK
        else throw new Error('请为 ' + (node.name || endpoint) + ' 设置 SSH 密钥文件或密码。')
      }
      clients.push(conn)
      await new Promise((resolve, reject) => {
        conn.on('error', (error) => {
          reject(error)
          stop(error.message)
        })
        conn.once('close', () => {
          const reason = 'SSH 连接已断开：' + endpoint
          reject(new Error(reason))
          stop(reason)
        })
        conn.once('ready', resolve)
        conn.connect(config)
      })
      return conn
    }

    try {
      let conn
      for (const node of route) {
        const socket = conn && await request(conn, 'forwardOut', '127.0.0.1', 0, node.host, Number(node.port || 22))
        socket?.on('error', () => {})
        conn = await connect(node, socket)
      }
      const stream = await request(conn, 'shell', { term: 'xterm-256color', cols: 100, rows: 30 })
      if (ending) throw new Error('SSH 连接已关闭。')
      session = newSession(host, opts, conn, stream)
      session.disconnect = () => stop('已关闭连接。')
      for (const output of [stream, stream.stderr]) {
        let encoding
        let decoder
        const write = (data) => {
          if (data && !session.closed) publish(session, 'term:data', { id: session.id, data })
        }
        output.on('data', (bytes) => {
          if (encoding !== session.encoding) {
            write(decoder?.end())
            encoding = session.encoding
            decoder = iconv.getDecoder(encoding)
          }
          write(decoder.write(bytes))
        })
        output.on('end', () => write(decoder?.end()))
        output.on('error', (error) => stop(error.message))
      }
      stream.once('close', () => stop('远端终端已退出。'))
      return { id: session.id }
    } catch (error) {
      stop(error.message)
      if (verificationError) throw verificationError
      if (challenge) return { trust: challenge }
      throw error
    }
  }

  return {
    open,
    get(id) {
      const session = sessions.get(id)
      return session?.closed ? undefined : session
    },
    attach(id) {
      const session = sessions.get(id)
      if (!session || session.attached) return
      session.attached = true
      for (const [event, payload] of session.buffer) send(event, payload)
      session.buffer = []
      if (session.closed) sessions.delete(id)
    },
    input(id, data) {
      const session = this.get(id)
      if (!session || typeof data !== 'string' || data.length > 1024 * 1024) return false
      if (session.fake) {
        if (data === '\x04') closed(session, '模拟远端断开。')
        else publish(session, 'term:data', { id, data })
      }
      else session.stream.write(iconv.encode(data, session.encoding))
      return true
    },
    encoding(id, encoding) {
      const session = this.get(id)
      if (session) session.encoding = getEncoding(encoding)
    },
    resize(id, cols, rows) {
      const session = this.get(id)
      if (!session || !Number.isInteger(cols) || !Number.isInteger(rows) || cols < 2 || rows < 2 || cols > 1000 || rows > 1000) return
      session.stream?.setWindow(rows, cols, 0, 0)
    },
    close(id) {
      const session = sessions.get(id)
      if (!session) return
      sessions.delete(id)
      closed(session, '已关闭连接。')
      session.disconnect?.()
    },
    closeAll() {
      for (const id of sessions.keys()) this.close(id)
    },
  }
}

module.exports = { createSessions }
