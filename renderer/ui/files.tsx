import { ArrowDown, ArrowUp, Folder, File, RefreshCw, Upload, X } from 'lucide-react'
import { useEffect, useRef, useState } from 'react'

export type FileEntry = { name: string; directory: boolean; symlink?: boolean; size?: number; modified?: number }
export type Listing = { directory: string; entries: FileEntry[] }
export type Transfer = {
  id: string; sessionId: string; target: string; name: string; direction: 'upload' | 'download'
  status: 'queued' | 'running' | 'done' | 'cancelled' | 'failed'; bytes: number; total: number; error?: string
}

export type FilesProps = {
  sessionId: string | null
  target: string
  transfers: Transfer[]
  onClose: () => void
  list: (id: string, directory?: string) => Promise<Listing>
  upload: (id: string, directory: string) => Promise<unknown>
  drop: (id: string, directory: string, files: File[]) => Promise<unknown>
  download: (id: string, file: string) => Promise<unknown>
  downloadBatch: (id: string, files: string[]) => Promise<unknown>
  cancel: (id: string) => Promise<void>
}

function storageSize(bytes = 0) {
  if (bytes < 1024) return bytes + ' B'
  if (bytes < 1024 * 1024) return (bytes / 1024).toFixed(1) + ' KB'
  return (bytes / (1024 * 1024)).toFixed(1) + ' MB'
}

export function FilesView(props: FilesProps) {
  const { sessionId, target, list, upload, drop, download, downloadBatch, cancel, transfers, onClose } = props
  const [path, setPath] = useState('')
  const [directory, setDirectory] = useState('')
  const [entries, setEntries] = useState<FileEntry[]>([])
  const [request, setRequest] = useState({ next: '', generation: 0 })
  const [waiting, setWaiting] = useState(Boolean(sessionId))
  const [error, setError] = useState('')
  const [selected, setSelected] = useState<string[]>([])
  const [chooser, setChooser] = useState(false)
  const [dragging, setDragging] = useState(false)
  const currentDirectory = useRef('')
  const downloads = entries.filter((entry) => !entry.directory && selected.includes(entry.name))

  function open(next: string) {
    if (!sessionId) return
    currentDirectory.current = next
    setWaiting(true)
    setRequest((current) => ({ next, generation: current.generation + 1 }))
  }

  useEffect(() => {
    if (!sessionId) return
    let current = true
    setError('')
    list(sessionId, request.next || undefined).then((result) => {
      if (!current) return
      currentDirectory.current = result.directory
      setDirectory(result.directory)
      setPath(result.directory)
      setEntries(result.entries.sort((a, b) => Number(Boolean(b.directory)) - Number(Boolean(a.directory)) || a.name.localeCompare(b.name)))
      setSelected([])
    }).catch((reason: Error) => {
      if (current) setError(reason.message.replace(/^Error invoking remote method '[^']+': Error: /, ''))
    }).finally(() => { if (current) setWaiting(false) })
    return () => { current = false }
  }, [sessionId, request, list])

  async function pick(direction: 'upload' | 'download', dropped?: File[]) {
    if (!sessionId || !directory || chooser) return
    if (direction === 'download' && !downloads.length) return
    setChooser(true)
    setError('')
    try {
      if (direction === 'upload') {
        if (dropped) await drop(sessionId, directory, dropped)
        else await upload(sessionId, directory)
        if (directory === currentDirectory.current) open(directory)
      } else if (downloads.length === 1) await download(sessionId, child(downloads[0].name))
      else await downloadBatch(sessionId, downloads.map((entry) => child(entry.name)))
    } catch (reason) {
      setError(String((reason as Error).message || reason).replace(/^Error invoking remote method '[^']+': Error: /, ''))
    } finally { setChooser(false) }
  }

  function child(name: string) { return directory.replace(/\/$/, '') + '/' + name }

  return (
    <>
      <div className="dock-header">
        <div><strong>远端文件</strong><small>{target || '未连接'}</small></div>
        <button className="tool-icon" aria-label="关闭远端文件" onClick={onClose}><X size={16} /></button>
      </div>
      <div className="file-overflow">
        {!sessionId ? <p className="dock-empty">连接主机后即可通过 SFTP 浏览文件。</p> : <>
          <form className="file-path" onSubmit={(event) => { event.preventDefault(); open(path.trim()) }}>
            <button type="button" className="tool-icon" aria-label="上一级" disabled={!directory || directory === '/' || waiting}
              onClick={() => open(directory.slice(0, directory.lastIndexOf('/')) || '/')}><ArrowUp size={15} /></button>
            <input aria-label="远端路径" value={path} placeholder="远端绝对路径" onChange={(event) => setPath(event.currentTarget.value)} />
            <button type="button" className="tool-icon" aria-label="刷新文件" disabled={waiting} onClick={() => open(directory)}><RefreshCw size={15} /></button>
          </form>
          {error && <p className="dock-error" role="alert">{error}</p>}
          <div className="file-actions">
            <button className="workspace-button" disabled={!directory || waiting || chooser} onClick={() => void pick('upload')}><Upload size={14} /> 上传</button>
            <button className="workspace-button" disabled={!downloads.length || waiting || chooser} onClick={() => void pick('download')}><ArrowDown size={14} /> 下载{downloads.length > 1 ? ' ' + downloads.length + ' 项' : ''}</button>
            <small aria-live="polite">{waiting ? '正在读取…' : entries.length + ' 项'}</small>
          </div>
          <div className={'file-table' + (dragging ? ' file-dragging' : '')} role="group" aria-label="远端目录内容"
            onDragOver={(event) => {
              if (!event.dataTransfer.types.includes('Files')) return
              event.preventDefault()
              event.dataTransfer.dropEffect = waiting || chooser || !directory ? 'none' : 'copy'
              setDragging(event.dataTransfer.dropEffect === 'copy')
            }}
            onDragLeave={(event) => { if (!event.currentTarget.contains(event.relatedTarget as Node | null)) setDragging(false) }}
            onDrop={(event) => {
              event.preventDefault()
              setDragging(false)
              if (!waiting && event.dataTransfer.files.length) void pick('upload', Array.from(event.dataTransfer.files))
            }}>
            {entries.map((entry) => (
              <button key={entry.name} className="file-row" aria-current={selected.includes(entry.name)} title={entry.name}
                onClick={(event) => {
                  if (event.ctrlKey || event.metaKey) setSelected((current) => current.includes(entry.name) ? current.filter((name) => name !== entry.name) : [...current, entry.name])
                  else if (event.shiftKey && selected.length) {
                    const start = entries.findIndex((item) => item.name === selected[0])
                    const end = entries.indexOf(entry)
                    if (start >= 0) setSelected([...new Set([...selected, ...entries.slice(Math.min(start, end), Math.max(start, end) + 1).map((item) => item.name)])])
                  } else setSelected([entry.name])
                }}
                onDoubleClick={() => { if (entry.directory || entry.symlink) open(child(entry.name)) }}
                onKeyDown={(event) => { if (event.key === 'Enter' && (entry.directory || entry.symlink)) open(child(entry.name)) }}>
                {entry.directory ? <Folder size={15} /> : <File size={15} />}
                <span>{entry.name}{entry.symlink ? ' ↗' : ''}</span>
                <small>{entry.directory ? '—' : storageSize(entry.size)}</small>
              </button>
            ))}
            {!waiting && !error && !entries.length && <p className="dock-empty">此目录为空。</p>}
          </div>
          <p className="file-drop-hint">拖入本地文件上传。按住 Ctrl 或 Shift 可多选下载。</p>
        </>}
        {!!transfers.length && <section className="transfer-list" aria-label="传输记录">
          <h3>传输</h3>
          {transfers.map((item) => (
            <article key={item.id}>
              <div><strong>{item.direction === 'upload' ? '上传' : '下载'} · {item.name}</strong>
                {(item.status === 'running' || item.status === 'queued') && <button className="tool-icon" onClick={() => void cancel(item.id)} aria-label={'取消 ' + item.name}><X size={14} /></button>}
              </div>
              <small>{item.target} · {item.error || (item.status === 'queued' ? '排队中' : item.status === 'done' ? '已完成' : item.status === 'cancelled' ? '已取消' : item.status === 'failed' ? '失败' : storageSize(item.bytes) + ' / ' + storageSize(item.total))}</small>
              {item.status === 'running' && <progress max={Math.max(1, item.total)} value={Math.min(item.bytes, item.total)} />}
            </article>
          ))}
        </section>}
      </div>
    </>
  )
}
