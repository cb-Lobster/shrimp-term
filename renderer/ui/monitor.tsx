import { Activity, LayoutGrid, List, Pause, Play, Search, Terminal } from 'lucide-react'
import { useEffect, useState } from 'react'
import type { Host } from './ipc'

type Sample = {
  cpuTotal: number; cpuIdle: number; uptime: number
  memoryTotal: number; memoryUsed: number
  diskTotal: number; diskUsed: number; diskFree: number
  received: number; sent: number
}
type Point = Sample & { at: number; cpu: number | null; down: number | null; up: number | null }
type Reading = { session: string; points: Point[]; error?: string }
export type MonitorProps = {
  hosts: Host[]
  connectionsKey: string
  sample: (id: string) => Promise<Sample>
  stop: (id: string) => Promise<unknown>
  connect: (host: Host) => void
}

function percent(used: number, total: number) { return Math.min(100, Math.max(0, used / total * 100)) }
function usage(value: number | null | undefined) { return value == null ? '—' : value.toFixed(1) + '%' }
function size(value: number | undefined, rate = false) {
  if (value == null) return '—'
  const units = ['B', 'KiB', 'MiB', 'GiB', 'TiB']
  let index = 0
  while (value >= 1024 && index < units.length - 1) { value /= 1024; index++ }
  return value.toFixed(index ? 1 : 0) + ' ' + units[index] + (rate ? '/s' : '')
}

function point(sample: Sample, previous?: Point): Point {
  const elapsed = sample.uptime - (previous?.uptime ?? sample.uptime)
  const cpuTotal = sample.cpuTotal - (previous?.cpuTotal ?? sample.cpuTotal)
  const cpuIdle = sample.cpuIdle - (previous?.cpuIdle ?? sample.cpuIdle)
  const rate = (current: number, before: number) => elapsed > 0 && current >= before ? (current - before) / elapsed : null
  return {
    ...sample, at: Date.now(),
    cpu: elapsed > 0 && cpuTotal > 0 && cpuIdle >= 0 && cpuIdle <= cpuTotal ? percent(cpuTotal - cpuIdle, cpuTotal) : null,
    down: rate(sample.received, previous?.received ?? sample.received),
    up: rate(sample.sent, previous?.sent ?? sample.sent),
  }
}

function Trend({ points, keyName, minutes }: { points: Point[]; keyName: 'cpu' | 'memory'; minutes: number }) {
  const end = points.at(-1)?.at
  if (!end) return null
  const start = end - minutes * 60_000
  const span = (end - start) / 35
  const bins = Array.from({ length: 36 }, () => null as number | null)
  for (const item of points) {
    if (item.at < start) continue
    const value = keyName === 'cpu' ? item.cpu : percent(item.memoryUsed, item.memoryTotal)
    if (value !== null) bins[Math.min(35, Math.floor((item.at - start) / span))] = value
  }
  return <div className="monitor-trend" aria-hidden="true">{bins.map((value, index) =>
    <i key={index} style={{ height: value == null ? 0 : Math.max(2, value) + '%' }} />)}</div>
}

export function MonitorView({ hosts, connectionsKey, sample, stop, connect }: MonitorProps) {
  const [running, setRunning] = useState(false)
  const [mode, setMode] = useState<'cards' | 'list'>('cards')
  const [interval, setIntervalSeconds] = useState(5)
  const [minutes, setMinutes] = useState(15)
  const [query, setQuery] = useState('')
  const [readings, setReadings] = useState(() => new Map<string, Reading>())
  const connections = new Map<string, string>(JSON.parse(connectionsKey))

  useEffect(() => {
    if (!running) return
    const targets: [string, string][] = JSON.parse(connectionsKey)
    let cancelled = false
    let timer: ReturnType<typeof setTimeout>
    const inFlight = new Set<string>()
    async function poll() {
      const started = Date.now()
      let cursor = 0
      async function worker() {
        while (!cancelled && cursor < targets.length) {
          const [host, session] = targets[cursor++]
          inFlight.add(session)
          try {
            const result = await sample(session)
            if (cancelled) return
            setReadings((current) => {
              const previous = current.get(host)
              const points = previous?.session === session ? previous.points : []
              const next = point(result, points.at(-1))
              const history = points.filter((item) => item.at >= next.at - 3_600_000).slice(-720)
              return new Map(current).set(host, { session, points: [...history, next] })
            })
          } catch (reason) {
            if (cancelled) return
            const error = String((reason as Error).message || reason).replace(/^Error invoking remote method '[^']+': Error: /, '')
            setReadings((current) => {
              const previous = current.get(host)
              return new Map(current).set(host, { session, points: previous?.session === session ? previous.points : [], error })
            })
          } finally { inFlight.delete(session) }
        }
      }
      await Promise.all(Array.from({ length: Math.min(6, targets.length) }, worker))
      if (!cancelled && targets.length) timer = setTimeout(poll, Math.max(0, interval * 1000 - (Date.now() - started)))
    }
    void poll()
    return () => {
      cancelled = true
      clearTimeout(timer)
      for (const session of inFlight) void stop(session).catch(() => {})
    }
  }, [running, interval, connectionsKey, sample, stop])

  const matches = hosts.filter((host) => !host.disabled && [host.name, host.host, host.group, host.user]
    .some((value) => value?.toLowerCase().includes(query.trim().toLowerCase())))
  const connected = matches.filter((host) => connections.has(host.id)).length

  return <section className="monitor-workspace" aria-label="监控面板">
    <header className="monitor-head">
      <div><h1><Activity size={21} /> 主机监控</h1><p>{connected} / {matches.length} 台已连接</p></div>
      <button className={'workspace-button' + (running ? '' : ' primary-action')} onClick={() => setRunning(!running)}>
        {running ? <Pause size={16} /> : <Play size={16} />}{running ? '暂停监控' : '开始监控'}
      </button>
    </header>
    <div className="monitor-tools">
      <div className="monitor-modes" aria-label="监控布局">
        <button className="workspace-button" aria-pressed={mode === 'cards'} onClick={() => setMode('cards')}><LayoutGrid size={15} /> 卡片</button>
        <button className="workspace-button" aria-pressed={mode === 'list'} onClick={() => setMode('list')}><List size={15} /> 列表</button>
      </div>
      <label className="monitor-search"><Search size={16} /><input type="search" aria-label="搜索监控主机" placeholder="搜索主机、地址或分组" value={query} onChange={(event) => setQuery(event.target.value)} /></label>
      <select aria-label="采样间隔" value={interval} onChange={(event) => setIntervalSeconds(Number(event.target.value))}>
        {[5, 10, 30, 60].map((seconds) => <option key={seconds} value={seconds}>每 {seconds} 秒</option>)}
      </select>
      {mode === 'cards' && <select aria-label="趋势范围" value={minutes} onChange={(event) => setMinutes(Number(event.target.value))}>
        {[5, 15, 60].map((range) => <option key={range} value={range}>最近 {range} 分钟</option>)}
      </select>}
    </div>
    {!matches.length && <p className="dock-empty">{query ? '没有匹配的主机。' : '在主机库添加 Linux 主机后即可监控。'}</p>}
    <div className={'monitor-hosts ' + mode}>
      {matches.map((host) => {
        const session = connections.get(host.id)
        const reading = readings.get(host.id)
        const latest = reading?.points.at(-1)
        const failed = !!session && session === reading?.session && !!reading?.error && running
        const status = !session ? '未连接' : !running ? latest ? '已暂停' : '未开始'
          : failed ? '读取失败' : session !== reading?.session || !latest ? '正在读取' : '监控中'
        const memory = latest && percent(latest.memoryUsed, latest.memoryTotal)
        const disk = latest && percent(latest.diskUsed, latest.diskUsed + latest.diskFree || latest.diskTotal)
        return <article className="monitor-host" key={host.id}>
          <header>
            <div className="monitor-host-icon"><Terminal size={19} /></div>
            <div><strong>{host.name}</strong><small>{host.host}{host.port !== 22 ? ':' + host.port : ''}</small></div>
            <button className="workspace-button" onClick={() => connect(host)}>{session ? '打开终端' : '连接'}</button>
          </header>
          <div className="monitor-metrics">
            <div><span>CPU</span><b>{usage(latest?.cpu)}</b>{mode === 'cards' && <Trend points={reading?.points || []} keyName="cpu" minutes={minutes} />}</div>
            <div><span>内存</span><b>{usage(memory)}</b>{mode === 'cards' && latest && <small>{size(latest.memoryUsed)} / {size(latest.memoryTotal)}</small>}
              {mode === 'cards' && <Trend points={reading?.points || []} keyName="memory" minutes={minutes} />}</div>
            <div><span>根分区 /</span><b>{usage(disk)}</b>{mode === 'cards' && latest && <><small>{size(latest.diskUsed)} 已用 · {size(latest.diskFree)} 可用</small><progress aria-label="根分区使用率" max={100} value={disk} /></>}</div>
            <div><span>网络</span><b>↓ {size(latest?.down ?? undefined, true)}</b><b>↑ {size(latest?.up ?? undefined, true)}</b></div>
          </div>
          <footer><span className={failed ? 'monitor-error' : session && running && latest ? 'monitor-live' : ''}>{status}</span>
            {failed && <small title={reading?.error}>{reading?.error}</small>}
            {latest && !failed && <time dateTime={new Date(latest.at).toISOString()}>{new Date(latest.at).toLocaleTimeString('zh-CN', { hour12: false })}</time>}
          </footer>
        </article>
      })}
    </div>
  </section>
}
