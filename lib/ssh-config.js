'use strict'

const fs = require('node:fs')
const os = require('node:os')
const path = require('node:path')
const { randomUUID } = require('node:crypto')
const { isIP } = require('node:net')

const endpoint = (name) => /^[\w.-]+$/.test(name) || isIP(name) === 6
const literal = (pattern) => !/[!*?]/.test(pattern) && endpoint(pattern)

function matches(pattern, alias) {
  const expression = [...pattern].map((char) => {
    if (char === '*') return '.*'
    if (char === '?') return '.'
    return /[\w-]/.test(char) ? char : '\\' + char
  }).join('')
  return new RegExp('^' + expression + '$', 'i').test(alias)
}

function argumentsFor(value) {
  return Array.from(value.matchAll(/(?:[^\s#"']+|"[^"]*"|'[^']*')+|(#.*$)/g),
    (match) => match[1] ? null : match[0].replace(/"([^"]*)"|'([^']*)'/g, (_all, double, single) => double ?? single))
    .filter((item) => item !== null)
}

function parseBlocks(text) {
  const blocks = [{ patterns: ['*'], values: [] }]
  let block = blocks[0]
  const unsupported = new Set()
  for (const line of text.replace(/^\uFEFF/, '').split(/\r?\n/)) {
    const match = /^\s*([A-Za-z][A-Za-z0-9]*)[ \t]*(?:=[ \t]*|[ \t]+)(.*)$/.exec(line)
    if (!match) continue
    const key = match[1].toLowerCase()
    const values = argumentsFor(match[2])
    if (!values.length) continue
    if (key === 'include' || key === 'match') unsupported.add(match[1])
    if (key === 'host') {
      block = { patterns: values, values: [] }
      blocks.push(block)
    } else if (key === 'match') block = null
    else if (block) block.values.push([key, values[0]])
  }
  return { blocks, unsupported: [...unsupported] }
}

function importConfig(text, saved, { home = os.homedir(), login = os.userInfo().username } = {}) {
  const { blocks, unsupported } = parseBlocks(text)
  const aliases = new Set(blocks.flatMap((block) => block.patterns.filter(literal)).map((name) => name.toLowerCase()))
  if (aliases.size > 500) throw new Error('OpenSSH 配置每次最多导入 500 个主机别名。')
  const existing = new Map(saved.filter((host) => host.opensshAlias).map((host) => [host.opensshAlias, host]))
  const created = new Map()
  const skipped = []

  function config(alias, userOverride, portOverride) {
    const options = new Map()
    const keys = []
    for (const { patterns, values } of blocks) {
      if (patterns.some((item) => item.startsWith('!') && matches(item.slice(1), alias))) continue
      if (!patterns.some((item) => !item.startsWith('!') && matches(item, alias))) continue
      for (const [key, value] of values) {
        if (key === 'identityfile') keys.push(value)
        if (!options.has(key)) options.set(key, value)
      }
    }
    const host = (options.get('hostname') || alias).replace(/%h/g, alias)
    const user = userOverride || options.get('user') || login
    const port = Number(portOverride || options.get('port') || 22)
    if (!endpoint(host) || !Number.isInteger(port) || port < 1 || port > 65535 || !user || /[\s\0]/.test(user)) {
      throw new Error('地址、端口或登录用户无效')
    }
    const proxy = [...options].find(([key]) => key === 'proxyjump' || key === 'proxycommand')
    if (proxy?.[0] === 'proxycommand' && proxy[1].toLowerCase() !== 'none') throw new Error('使用了 ProxyCommand')
    const jumps = proxy?.[0] === 'proxyjump' && proxy[1].toLowerCase() !== 'none' ? proxy[1].split(',') : []
    if (jumps.length > 5) throw new Error('跳板机超过 5 台')
    const replacements = { '%': '%', d: home, h: host, n: alias, p: String(port), r: user, u: login }
    const keyPaths = keys.filter((key) => key.toLowerCase() !== 'none').map((key) => key
      .replace(/^~(?=[\\/])/, () => home)
      .replace(/%([%a-zA-Z])/g, (original, token) => replacements[token] ?? original))
      .map((key) => path.isAbsolute(key) ? path.normalize(key) : path.resolve(home, key))
    if (!keys.length) {
      for (const file of ['id_ed25519', 'id_ecdsa', 'id_rsa']) {
        const key = path.join(home, '.ssh', file)
        if (fs.existsSync(key)) keyPaths.push(key)
      }
    }
    return { host, user, port, key: keyPaths[0], jumps }
  }

  function add(alias, seen = [], user, port) {
    const handle = user || port ? (user ? user + '@' : '') + alias + (port ? ':' + port : '') : alias
    if (seen.includes(handle) || seen.length > 5) throw new Error('跳板机链路循环或过长')
    if (existing.has(handle)) return existing.get(handle)
    if (created.has(handle)) return created.get(handle)
    const { jumps, ...entry } = config(alias, user, port)
    const jumpHosts = jumps.map((value) => {
      const match = /^(?:([^@\s]+)@)?(\[[^\]]+\]|[\w.-]+)(?::(\d+))?$/.exec(value)
      if (!match) throw new Error('ProxyJump 格式无效')
      return add(match[2].replace(/^\[|\]$/g, '').toLowerCase(), [...seen, handle], match[1], match[3]).id
    })
    const draft = { ...entry, id: randomUUID(), name: handle, opensshAlias: handle, jumpHosts }
    created.set(handle, draft)
    return draft
  }

  const accepted = new Set()
  for (const alias of aliases) {
    try {
      const host = add(alias)
      const route = resolveRoute(host, [...saved, ...created.values()])
      for (const item of route) accepted.add(item.id)
    } catch (error) { skipped.push(alias + '（' + error.message + '）') }
  }
  return {
    hosts: [...created.values()].filter((item) => accepted.has(item.id)),
    duplicates: [...aliases].filter((alias) => existing.has(alias)).length,
    skipped, unsupported,
  }
}

function resolveRoute(host, hosts) {
  const byId = new Map(hosts.map((item) => [item.id, item]))
  const route = []
  const visited = new Set()
  function append(item, nested) {
    if (!item || item.disabled) throw new Error('跳板机不存在或已禁用。')
    if (visited.has(item.id)) throw new Error('跳板机链路存在循环或重复主机。')
    if (visited.size >= 6) throw new Error('跳板机链路最多支持 5 跳。')
    visited.add(item.id)
    if (nested) {
      for (const [index, id] of (item.jumpHosts || []).entries()) append(byId.get(id), index === 0)
    }
    route.push(item)
  }
  append(host, true)
  return route
}

module.exports = { importConfig, resolveRoute }
