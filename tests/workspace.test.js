'use strict'

const assert = require('node:assert/strict')
const fs = require('node:fs/promises')
const net = require('node:net')
const os = require('node:os')
const path = require('node:path')
const { generateKeyPairSync } = require('node:crypto')
const { once } = require('node:events')
const { test } = require('node:test')
const { Server } = require('ssh2')
const { createMonitor, parseSample } = require('../lib/monitor')
const { importConfig, resolveRoute } = require('../lib/ssh-config')
const { createSessions } = require('../lib/ssh')

test('OpenSSH import resolves aliases, patterns, key paths and ordered jumps', () => {
  const home = os.tmpdir()
  const source = `
Host internal
  HostName = 10.0.0.10
  IdentityFile "~/.ssh/key #2"
  ProxyJump relay,deploy@gateway:2222
Host relay
  HostName 192.0.2.10
Host gateway
  HostName 192.0.2.20
Host cycle
  ProxyJump cycle
Host external
  ProxyCommand unsafe-action
Match exec unsafe-action
  HostName unexpected.example
Host * !relay
  User operations
  Port 2200
`
  const config = importConfig(source, [], { home, login: 'local' })
  const host = config.hosts.find((entry) => entry.name === 'internal')
  assert.equal(host.key, path.join(home, '.ssh', 'key #2'))
  assert.deepEqual(resolveRoute(host, config.hosts).map((item) => [item.host, item.user, item.port]), [
    ['192.0.2.10', 'local', 22], ['192.0.2.20', 'deploy', 2222], ['10.0.0.10', 'operations', 2200],
  ])
  assert.deepEqual(config.skipped.map((entry) => entry.split('（')[0]), ['cycle', 'external'])
  assert.deepEqual(config.unsupported, ['Match'])
  const reimport = importConfig(source, config.hosts, { home, login: 'local' })
  assert.equal(reimport.duplicates, 3)
  assert.deepEqual(reimport.hosts, [])
})

const sampleText = [
  'cpu 100 5 10 200 15 1 2 0 20 0', 'MemTotal: 1000 kB', 'MemAvailable: 250 kB',
  'disk 2000 1000 900', 'net 87654 12345', 'uptime 123.4',
].join('\n')

test('Linux monitor validates output and excludes CPU guest time from total', () => {
  const sample = parseSample(sampleText)
  assert.equal(sample.cpuTotal, 333)
  assert.equal(sample.cpuIdle, 215)
  assert.equal(sample.memoryUsed, 750 * 1024)
  assert.equal(sample.diskFree, 900 * 1024)
  assert.equal(sample.sent, 12345)
  assert.throws(() => parseSample('cpu 1 2 3 4'), /无法读取/)
})

test('ProxyJump verifies both keys, then runs monitoring through the target SSH connection', { timeout: 15_000 }, async () => {
  const temp = await fs.mkdtemp(path.join(os.tmpdir(), 'shrimp-jump-'))
  const clients = new Set()
  const sockets = new Set()
  const servers = []
  async function start(onReady) {
    const key = generateKeyPairSync('rsa', { modulusLength: 2048 }).privateKey.export({ type: 'pkcs1', format: 'pem' })
    const server = new Server({ hostKeys: [key] }, (client) => {
      clients.add(client)
      client.on('error', () => {})
      client.on('close', () => clients.delete(client))
      client.on('authentication', (context) => context.method === 'password' ? context.accept() : context.reject(['password']))
      client.once('ready', () => onReady(client))
    })
    servers.push(server)
    const ready = once(server, 'listening')
    server.listen(0, '127.0.0.1')
    await ready
    return { host: '127.0.0.1', user: 'tester', port: server.address().port }
  }
  const sessions = createSessions({ keyFile: path.join(temp, 'known.json'), password: () => 'test', send() {}, onClose() {} })
  try {
    let execs = 0
    const target = await start((client) => client.on('session', (accept) => {
      const session = accept()
      session.on('pty', (allow) => allow())
      session.on('shell', (allow) => allow().write('ready\r\n'))
      session.on('exec', (allow, deny, { command }) => {
        if (!command.includes('/proc/net/dev') || !command.includes('df -Pk /')) return deny()
        execs++
        const channel = allow()
        channel.resume()
        channel.write(sampleText)
        channel.exit(0)
        channel.end()
      })
    }))
    const jump = await start((client) => client.on('tcpip', (accept, reject, destination) => {
      if (destination.destIP !== target.host || destination.destPort !== target.port) return reject()
      const socket = net.createConnection(target.port, target.host)
      sockets.add(socket)
      socket.once('error', () => socket.destroy())
      socket.once('close', () => sockets.delete(socket))
      socket.once('connect', () => {
        const channel = accept()
        channel.on('error', () => socket.destroy())
        channel.once('close', () => socket.destroy())
        socket.pipe(channel).pipe(socket)
      })
    }))
    target.id = 'target'
    jump.id = 'jump'
    target.jumpHosts = [jump.id]
    const route = resolveRoute(target, [target, jump])
    const first = await sessions.open(target, {}, route)
    assert.equal(first.trust.endpoint, jump.host + ':' + jump.port)
    const second = await sessions.open(target, { trustToken: first.trust.token }, route)
    assert.equal(second.trust.endpoint, target.host + ':' + target.port)
    const { id } = await sessions.open(target, { trustToken: second.trust.token }, route)
    sessions.attach(id)
    const monitor = createMonitor((id) => sessions.get(id))
    const readings = await Promise.all([monitor.sample(id), monitor.sample(id)])
    assert.equal(readings[0].received, 87654)
    assert.deepEqual(readings[0], readings[1])
    assert.equal(execs, 1)
    sessions.close(id)
    assert.throws(() => monitor.sample(id), /请先连接/)
  } finally {
    sessions.closeAll()
    for (const socket of sockets) socket.destroy()
    for (const client of clients) client.end()
    for (const server of servers) server.close()
    await fs.rm(temp, { recursive: true, force: true, maxRetries: 2 })
  }
})
