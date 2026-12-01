'use strict'

const fs = require('node:fs')
const fsp = require('node:fs/promises')
const path = require('node:path')
const { randomUUID } = require('node:crypto')
const { Transform } = require('node:stream')
const { pipeline } = require('node:stream/promises')

function remotePath(value) {
  if (typeof value !== 'string' || !value.startsWith('/') || value.length > 4096 || value.includes('\0')) {
    throw new Error('请输入远端绝对路径。')
  }
  return path.posix.normalize(value)
}

function remoteChild(parent, name) {
  if (typeof name !== 'string' || !name || name === '.' || name === '..' || /[/\0]/.test(name)) {
    throw new Error('文件名无效。')
  }
  return path.posix.join(remotePath(parent), name)
}

function request(sftp, method, ...args) {
  return new Promise((resolve, reject) => {
    let timer
    const done = (error, result) => {
      clearTimeout(timer)
      sftp.removeListener('close', closed)
      if (error) reject(error)
      else resolve(result)
    }
    const closed = () => done(new Error('SFTP 通道已关闭。'))
    timer = setTimeout(() => done(new Error('SFTP 请求超时。')), 20_000)
    sftp.once('close', closed)
    try { sftp[method](...args, done) } catch (error) { done(error) }
  })
}

function createFiles({ session, notify, chooseUpload, chooseDownload, chooseDownloadFolder }) {
  const active = new Map()
  const batchLimit = 50

  function get(id) {
    const bound = session(id)
    if (!bound) throw new Error('请先连接终端。')
    return bound
  }

  async function open(bound) {
    const sftp = await request(bound.conn, 'sftp')
    sftp.on('error', () => {})
    return sftp
  }

  function update(transfer, patch) {
    Object.assign(transfer, patch)
    notify({ ...transfer })
  }

  function enqueue(bound, direction, file) {
    const id = randomUUID()
    const controller = new AbortController()
    const record = { id, sessionId: bound.id, target: bound.target, direction, name: file, total: 0, bytes: 0, status: 'queued' }
    const task = { controller, record }
    active.set(id, task)
    update(record, {})
    return task
  }

  async function transfer({ controller, record }, run) {
    if (controller.signal.aborted) return record
    update(record, { status: 'running' })
    let bytes = 0
    let last = 0
    const progress = new Transform({
      transform(chunk, _encoding, callback) {
        bytes += chunk.length
        if (Date.now() - last >= 120) {
          last = Date.now()
          update(record, { bytes })
        }
        callback(null, chunk)
      },
    })
    try {
      await run(progress, controller.signal, (total) => update(record, { total }))
      update(record, { status: 'done', bytes })
    } catch (error) {
      update(record, {
        status: controller.signal.aborted ? 'cancelled' : 'failed',
        bytes,
        error: controller.signal.aborted ? '传输已停止。' : error.message,
      })
    } finally {
      active.delete(record.id)
    }
    return record
  }

  function cancel(task) {
    if (!task) return
    task.controller.abort()
    if (task.record.status === 'queued') {
      update(task.record, { status: 'cancelled' })
      active.delete(task.record.id)
    }
  }

  async function batch(bound, direction, entries, run) {
    const queued = entries.map((value) => ({
      value,
      task: enqueue(bound, direction, (direction === 'upload' ? path : path.posix).basename(value)),
    }))
    const results = []
    for (const { value, task } of queued) {
      results.push(await transfer(task, (meter, signal, total) => {
        if (session(bound.id) !== bound) throw new Error('原连接已断开。')
        return run(value, meter, signal, total)
      }))
    }
    return results
  }

  function paths(values, validate) {
    if (!Array.isArray(values) || values.length > batchLimit || values.some((item) => !validate(item))) {
      throw new Error('每批最多传输 50 个有效文件。')
    }
    return [...new Set(values)]
  }

  async function upload(bound, parent, local, meter, signal, total) {
    const target = remoteChild(parent, path.basename(local))
    const stat = await fsp.stat(local)
    if (!stat.isFile()) throw new Error('请选择普通文件。')
    total(stat.size)
    if (bound.fake) return
    signal.throwIfAborted()
    const sftp = await open(bound)
    const temporary = remoteChild(parent, '.shrimp-' + randomUUID() + '.part')
    let needsCleanup = false
    try {
      const exists = await request(sftp, 'lstat', target).then(() => true, (error) => {
        if (error.code === 2) return false
        throw error
      })
      if (exists) throw new Error('远端已有同名文件。请先重命名本地文件。')
      signal.throwIfAborted()
      const destination = sftp.createWriteStream(temporary, { flags: 'wx' })
      destination.once('open', () => { needsCleanup = true })
      await pipeline(fs.createReadStream(local), meter, destination, { signal })
      signal.throwIfAborted()
      await request(sftp, 'rename', temporary, target)
      needsCleanup = false
    } finally {
      if (needsCleanup) await request(sftp, 'unlink', temporary).catch(() => {})
      sftp.end()
    }
  }

  async function download(bound, target, local, overwrite, meter, signal, total) {
    if (bound.fake) return
    signal.throwIfAborted()
    const sftp = await open(bound)
    const temporary = path.join(path.dirname(local), '.shrimp-' + randomUUID() + '.part')
    try {
      const attrs = await request(sftp, 'stat', target)
      if (!attrs.isFile()) throw new Error('请选择普通文件。')
      total(attrs.size)
      signal.throwIfAborted()
      if (!overwrite && await fsp.lstat(local).then(() => true, (error) => {
        if (error.code === 'ENOENT') return false
        throw error
      })) throw new Error('本地已有同名文件。')
      await pipeline(sftp.createReadStream(target), meter, fs.createWriteStream(temporary, { flags: 'wx' }), { signal })
      signal.throwIfAborted()
      if (overwrite) await fsp.rename(temporary, local)
      else {
        try { await fsp.link(temporary, local) } catch (error) {
          if (!['EPERM', 'EXDEV', 'ENOSYS', 'ENOTSUP', 'EOPNOTSUPP'].includes(error.code)) throw error
          await fsp.copyFile(temporary, local, fs.constants.COPYFILE_EXCL)
        }
      }
    } finally {
      sftp.end()
      await fsp.rm(temporary, { force: true })
    }
  }

  return {
    async list(id, directory) {
      const bound = get(id)
      if (bound.fake) {
        return {
          directory: directory || '/home/demo',
          entries: [{ name: 'logs', directory: true, size: 0 }, { name: 'readme.txt', directory: false, size: 48 }],
        }
      }
      const sftp = await open(bound)
      try {
        const canonical = await request(sftp, 'realpath', directory ? remotePath(directory) : '.')
        const entries = await request(sftp, 'readdir', canonical)
        return {
          directory: remotePath(canonical),
          entries: entries.filter(({ filename }) => filename !== '.' && filename !== '..').map(({ filename, attrs }) => ({
            name: filename, directory: attrs.isDirectory(), symlink: attrs.isSymbolicLink(), size: attrs.size, modified: attrs.mtime,
          })),
        }
      } finally { sftp.end() }
    },
    async upload(id, directory, dropped) {
      const bound = get(id)
      const parent = remotePath(directory)
      const chosen = dropped ?? await chooseUpload()
      if (!chosen) return
      if (get(id) !== bound) throw new Error('原连接已变化，请重新选择文件。')
      const locals = paths(typeof chosen === 'string' && dropped == null ? [chosen] : chosen,
        (value) => typeof value === 'string' && value.length <= 4096 && !value.includes('\0') && path.isAbsolute(value))
      const results = await batch(bound, 'upload', locals, (local, ...args) => upload(bound, parent, local, ...args))
      return typeof chosen === 'string' ? results[0] : results
    },
    async download(id, remote) {
      const bound = get(id)
      const target = remotePath(remote)
      const name = path.posix.basename(target)
      if (bound.fake) return
      const local = await chooseDownload(name)
      if (!local) return
      if (get(id) !== bound) throw new Error('原连接已变化，请重新选择文件。')
      return transfer(enqueue(bound, 'download', name), (...args) => download(bound, target, local, true, ...args))
    },
    async downloadBatch(id, remotes) {
      const bound = get(id)
      const targets = paths(remotes, (value) => typeof value === 'string').map(remotePath)
      if (!targets.length) return
      const directory = await chooseDownloadFolder()
      if (!directory) return
      if (get(id) !== bound) throw new Error('原连接已变化，请重新选择文件。')
      return batch(bound, 'download', [...new Set(targets)], (target, ...args) => {
        const name = path.posix.basename(target)
        if (!name || name === '.' || name === '..' || /[<>:"/\\|?*\x00-\x1f]|[. ]$|^(con|prn|aux|nul|com[1-9¹²³]|lpt[1-9¹²³])(?:\.|$)/i.test(name)) {
          throw new Error('该文件名无法保存到本地。可单独下载并重命名。')
        }
        return download(bound, target, path.join(directory, name), false, ...args)
      })
    },
    cancel(id) { cancel(active.get(id)) },
    disconnect(id) {
      for (const task of active.values()) {
        if (task.record.sessionId === id) cancel(task)
      }
    },
  }
}

module.exports = { createFiles }
