'use strict'

const { execBackground } = require('./background')

const SAMPLE = [
  'export LC_ALL=C',
  'test -r /proc/stat && test -r /proc/meminfo && test -r /proc/net/dev || exit 1',
  "awk '/^cpu / { print; exit }' /proc/stat",
  "awk '/^(MemTotal|MemAvailable|MemFree|Buffers|Cached):/ { print }' /proc/meminfo",
  "df -Pk / | awk 'NR == 2 { print \"disk\", $(NF-4), $(NF-3), $(NF-2) }'",
  "awk -F: 'NR > 2 && $1 !~ /^ *lo *$/ { split($2, fields, \" \"); rx += fields[1]; tx += fields[9] } END { printf \"net %.0f %.0f\\n\", rx, tx }' /proc/net/dev",
  "awk '{ print \"uptime\", $1 }' /proc/uptime",
].join('\n')

function parseSample(output) {
  const rows = new Map(output.split(/\r?\n/).map((line) => {
    const [key, ...values] = line.trim().split(/\s+/)
    return [key.replace(/:$/, ''), values.map(Number)]
  }))
  const cpu = rows.get('cpu')?.slice(0, 8) || []
  const [diskTotal, diskUsed, diskFree] = rows.get('disk') || []
  const [received, sent] = rows.get('net') || []
  const [uptime] = rows.get('uptime') || []
  const memory = (key) => rows.get(key)?.[0]
  const memoryTotal = memory('MemTotal')
  const memoryFree = memory('MemAvailable') ?? (memory('MemFree') + memory('Buffers') + memory('Cached'))
  const values = [...cpu, diskTotal, diskUsed, diskFree, received, sent, uptime, memoryTotal, memoryFree]
  if (cpu.length < 4 || !values.every((value) => Number.isFinite(value) && value >= 0) || !memoryTotal || !diskTotal) {
    throw new Error('无法读取 Linux 主机指标。')
  }
  return {
    cpuTotal: cpu.reduce((total, value) => total + value, 0),
    cpuIdle: cpu[3] + (cpu[4] || 0),
    memoryTotal: memoryTotal * 1024, memoryUsed: Math.max(0, memoryTotal - memoryFree) * 1024,
    diskTotal: diskTotal * 1024, diskUsed: diskUsed * 1024, diskFree: diskFree * 1024,
    received, sent, uptime,
  }
}

function createMonitor(getSession) {
  const work = new Map()

  async function collect(session, signal) {
    if (session.fake) {
      const seconds = Date.now() / 1000
      return parseSample(
        `cpu ${Math.floor(seconds * 24)} 0 0 ${Math.floor(seconds * 76)} 0 0 0 0\n` +
        `MemTotal: 4194304 kB\nMemAvailable: 2584064 kB\ndisk 10485760 3500000 6985760\n` +
        `net ${Math.floor(seconds * 2208)} ${Math.floor(seconds * 964)}\nuptime ${seconds}\n`)
    }
    let stdout = ''
    const result = await execBackground(session.conn, SAMPLE, {
      signal, timeoutMs: 8000,
      onOutput: (stream, output) => { if (stream === 'stdout') stdout = output },
    })
    if (result.status !== 'succeeded') throw new Error(result.error || '无法读取 Linux 主机指标。')
    return parseSample(stdout)
  }

  function sample(id) {
    const session = getSession(id)
    if (!session) throw new Error('请先连接主机。')
    const existing = work.get(id)
    if (existing) {
      if (existing.controller.signal.aborted) return existing.result.catch(() => {}).then(() => sample(id))
      return existing.result
    }
    const controller = new AbortController()
    const result = collect(session, controller.signal).finally(() => work.delete(id))
    work.set(id, { controller, result })
    return result
  }

  return {
    sample,
    stop(id) { work.get(id)?.controller.abort() },
  }
}

module.exports = { createMonitor, parseSample }
