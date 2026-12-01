// 冒烟测试：真实 Electron 窗口 + 假后端，走一遍关键路径。
//
//   npm run smoke
//
// 实现方式：自己启动 Electron（--remote-debugging-port），再用 CDP 接管窗口。
// 不用 playwright 的 electron 启动器——它与本项目的 preload/主进程注入方式冲突。
//
// 使用假 SSH 会话与本地模型替身，走真实的模型工具调用与回复流程。

import { chromium } from 'playwright-core'
import { spawn } from 'node:child_process'
import { once } from 'node:events'
import { createServer } from 'node:http'
import { fileURLToPath } from 'node:url'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const PORT = 9333
const SERVICE_COMMAND = 'systemctl list-units --type=service --state=running --no-pager'
let heldRequest
let heldRequestClosed = false

const model = createServer(async (request, response) => {
  try {
    const chunks = []
    for await (const chunk of request) chunks.push(chunk)
    const { messages } = JSON.parse(Buffer.concat(chunks).toString('utf8'))
    const last = messages.at(-1)
    const question = messages.findLast((message) => message.role === 'user').content
    if (question === '停止模型测试') {
      heldRequest = response
      response.once('close', () => { heldRequestClosed = true })
      return
    }
    if (question === '停止命令测试') {
      if (last.role === 'tool') throw new Error('停止后不应再请求模型')
      const tool_calls = ['uptime', 'memory'].map((query) => ({
        id: 'stop-' + query, type: 'function',
        function: { name: 'inspect_host', arguments: JSON.stringify({ query }) },
      }))
      response.setHeader('Content-Type', 'application/json')
      response.end(JSON.stringify({ choices: [{ message: { tool_calls } }] }))
      return
    }
    let message = { content: '（冒烟固定回复）收到：' + question }
    if (last.role === 'tool') {
      const result = JSON.parse(last.content)
      if (result.status === 'cancelled') {
        message = { content: '已取消本次查询。' }
      } else if (result.status !== 'succeeded') {
        throw new Error('未收到成功的命令结果')
      } else if (question === '查询磁盘') {
        message = { content: '根分区检查已完成。' + result.stdout }
      } else {
        const count = result.stdout.split('\n').filter((line) => line.includes(' loaded active running ')).length
        if (count !== 32) throw new Error('模型未收到完整的测试清单')
        message = { content: '当前有 **' + count + ' 个**运行中的服务。网络服务包括 SSH 和 Nginx，Docker 管理容器，Cron 负责定时任务。' }
      }
    } else if (question === '查询磁盘' || question === '查询服务') {
      const disk = question === '查询磁盘'
      message = { tool_calls: [{
        id: 'inspect-1',
        type: 'function',
        function: disk
          ? { name: 'inspect_host', arguments: JSON.stringify({ query: 'disk' }) }
          : { name: 'propose_command', arguments: JSON.stringify({ command: SERVICE_COMMAND, note: '列出运行中的服务' }) },
      }] }
    }
    response.setHeader('Content-Type', 'application/json')
    response.end(JSON.stringify({ choices: [{ message }] }))
  } catch (error) {
    response.writeHead(500)
    response.end(error.message)
  }
})
model.listen(0, '127.0.0.1')
await once(model, 'listening')

let pass = 0
let fail = 0
const ok = (n) => { pass++; console.log('  ok   ' + n) }
const bad = (n, d) => { fail++; console.log('  FAIL ' + n + (d ? '\n         ' + String(d).slice(0, 300) : '')) }

async function check(name, fn) {
  try { await fn(); ok(name) } catch (e) { bad(name, e && e.message ? e.message : e) }
}

async function waitFor(fn, desc, timeout = 8000) {
  const t0 = Date.now()
  let last = null
  while (Date.now() - t0 < timeout) {
    try { const v = await fn(); if (v) return v } catch (e) { last = e }
    await new Promise((r) => setTimeout(r, 100))
  }
  throw new Error('等待超时：' + desc + (last ? '（' + last.message + '）' : ''))
}

const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'shrimp-smoke-'))
fs.writeFileSync(path.join(dataDir, 'settings.json'), JSON.stringify({
  onboarded: true, theme: 'dark', terminal: 'dark', fontSize: 12.5,
  agent: { baseUrl: 'http://127.0.0.1:9/v1', apiKey: 'smoke-key', model: 'smoke' },
}, null, 2))
fs.writeFileSync(path.join(dataDir, 'hosts.json'), JSON.stringify({
  groups: ['测试环境'],
  hosts: [{
    id: 'smoke1', name: 'SmokeHost', host: '127.0.0.1', port: 22, user: 'demo', group: '测试环境',
    agentFullAccess: false, // 旧版保存的默认值。
  }],
}, null, 2))
fs.writeFileSync(path.join(dataDir, 'history.json'), JSON.stringify({
  smoke1: {
    log: [{ cls: 'me', text: '旧版主对话' }],
    history: [{ role: 'user', content: '旧版主对话' }],
  },
  'smoke1-2': {
    hostId: 'smoke1', log: [{ cls: 'me', text: '旧版第二段对话' }], history: [],
  },
}))

const { default: electron } = await import('electron')
const executable = process.env.SHRIMP_SMOKE_PACKAGED || electron
const launchArgs = process.env.SHRIMP_SMOKE_PACKAGED ? [] : ['.']

function launchElectron() {
  const env = {
    ...process.env, SHRIMP_SMOKE: '1', SHRIMP_DATA_DIR: dataDir, SHRIMP_SMOKE_OFFSCREEN: '1',
    SHRIMP_SMOKE_MODEL_URL: 'http://127.0.0.1:' + model.address().port + '/v1',
  }
  delete env.ELECTRON_RUN_AS_NODE
  const child = spawn(executable, [...launchArgs, '--remote-debugging-port=' + PORT, '--user-data-dir=' + path.join(dataDir, 'chromium')], {
    cwd: ROOT, env, stdio: 'ignore', windowsHide: true,
  })
  child.on('error', (e) => console.error('  启动失败:', e.message))
  return child
}

async function connect() {
  const deadline = Date.now() + 20000
  let browser = null
  while (Date.now() < deadline && !browser) {
    try {
      browser = await chromium.connectOverCDP('http://127.0.0.1:' + PORT)
    } catch (e) {
      await new Promise((r) => setTimeout(r, 300))
    }
  }
  if (!browser) throw new Error('连不上 CDP 端口 ' + PORT)
  const ctx = browser.contexts()[0]
  const pages = ctx.pages()
  const page = pages.length ? pages[0] : await ctx.waitForEvent('page')
  await page.waitForLoadState('domcontentloaded')
  return { browser, page }
}

async function connectHost(page) {
  await page.getByRole('searchbox', { name: '搜索主机', exact: true }).fill('SmokeHost')
  await page.getByRole('searchbox', { name: '搜索主机', exact: true }).press('Enter')
  await waitFor(async () => (await page.locator('#subTarget').textContent()) === 'SmokeHost', '右侧绑定 SmokeHost')
  await waitFor(async () => (await page.locator('#connectionState').textContent()).endsWith('已连接'), 'SSH 会话已连接')
  await page.locator('#btnSubToggle').click()
  await waitFor(async () => page.locator('#subSend').isEnabled(), '发送按钮可用')
}

async function ask(page, text) {
  const previousReplies = await page.locator('#subLog .msg.bot').count()
  await page.fill('#subInput', text)
  await page.click('#subSend')
  await waitFor(async () => (await page.locator('#subLog .msg.bot').count()) > previousReplies, '助手回复出现')
}

async function openHistory(page) {
  await page.click('#subHist')
  await waitFor(async () => page.locator('#memsel.on').count(), '历史会话打开')
}

async function closeShell(page) {
  await page.evaluate(() => document.getElementById('memsel').classList.remove('on'))
}

async function main() {
  console.log('\n== 冒烟测试（Electron + 假后端） ==')
  let child = launchElectron()
  let { browser, page } = await connect()

  await check('标题显示版本号', async () => {
    await waitFor(async () => /ShrimpTerm v\d/.test(await page.title()), '标题含版本')
  })

  await check('助手入口位于标题栏且可打开面板', async () => {
    if (await page.locator('#titlebar #btnSubToggle').count() !== 1) throw new Error('标题栏中没有助手入口')
    if (await page.locator('#toolbar #btnSubToggle').count() !== 0) throw new Error('助手入口仍留在终端工具栏')
    await page.locator('#titlebar #btnSubToggle').click()
    await waitFor(async () => !await page.locator('#right').evaluate((node) => node.classList.contains('hidden')), '助手面板打开')
    await page.locator('#titlebar #btnSubToggle').click()
    await waitFor(async () => await page.locator('#right').evaluate((node) => node.classList.contains('hidden')), '助手面板收起')
  })

  await check('主机库可进入分组并切换列表', async () => {
    await page.getByRole('button', { name: '测试环境 1 台主机' }).click()
    await page.getByRole('button', { name: '切换列表视图' }).click()
    await waitFor(async () => page.locator('.library-grid.list').count(), '列表视图')
    await page.getByRole('button', { name: '切换网格视图' }).click()
  })

  await check('可保存和复制常用命令', async () => {
    await page.getByRole('button', { name: '常用命令' }).click()
    await page.getByRole('textbox', { name: '命令名称' }).fill('查看磁盘')
    await page.getByRole('textbox', { name: '命令内容' }).fill('df -h')
    await page.getByRole('button', { name: '保存命令' }).click()
    await page.locator('#snippetItems').getByRole('button', { name: '复制' }).click()
    await waitFor(async () => (await page.locator('#snippetMessage').textContent()).includes('已复制'), '已复制到剪贴板')
    await page.getByRole('button', { name: '关闭常用命令' }).click()
  })

  await check('点会话能连上并绑定右侧面板', () => connectHost(page))

  await check('提问能拿到回复', async () => {
    await ask(page, '你好')
    const txt = await page.locator('#subLog .msg.bot').last().textContent()
    if (!txt || !txt.includes('冒烟固定回复')) throw new Error('回复内容异常: ' + txt)
  })

  await check('SSH 命令状态和结果显示在 AI 对话中，终端没有命令回显', async () => {
    await page.fill('#subInput', '查询磁盘')
    await page.click('#subSend')
    await page.locator('#subHide').click()
    await page.locator('#btnSubToggle').click()
    await waitFor(async () => page.locator('#subLog .inline-task[data-status="succeeded"]').count(), '对话内命令已完成')
    await waitFor(async () => (await page.locator('#subLog .msg.bot').last().textContent()).includes('根分区检查已完成'), '模型总结出现')
    const answer = await page.locator('#subLog .msg.bot').last().textContent()
    if (!answer?.includes('根分区检查已完成')) throw new Error('助手没有用自然语言总结命令结果: ' + answer)
    if ((await page.locator('.xterm-rows').textContent()).includes('df -h')) throw new Error('后台命令出现在前台终端')
    if (!(await page.locator('#subLog .inline-task').textContent()).includes('smoke-output-ok')) throw new Error('缺少对话内命令输出')
    if (await page.locator('#taskButton, #taskPanel').count()) throw new Error('独立后台任务入口仍存在')
    await page.locator('#subHide').click()
  })

  await check('旧主机按新默认直接执行命令，长清单汇总到对话', async () => {
    await page.locator('#btnSubToggle').click()
    if (await page.locator('#subAccess').count()) throw new Error('输入框下方仍有权限按钮')
    await ask(page, '查询服务')
    const card = page.locator('#subLog .inline-task', { hasText: SERVICE_COMMAND }).last()
    if (await card.getAttribute('data-status') !== 'succeeded') throw new Error('命令未直接执行成功')
    if (!(await page.locator('#subLog .msg.bot').last().textContent()).includes('32 个')) throw new Error('模型未汇总服务清单')
    if (await card.evaluate((item) => item.open)) throw new Error('已完成的命令未折叠')
    if ((await page.locator('#subLog .msg.bot').last().textContent()).includes('fixture-28')) throw new Error('摘要包含原始清单')
    await card.locator('summary').click()
    const output = await card.locator('.inline-task-output pre').textContent()
    if (output.split('\n').length !== 32 || !output.includes('fixture-28.service')) throw new Error('折叠卡片未保留完整输出')
    await card.locator('summary').click()
  })

  await check('主机显式开启确认后仍可在对话里取消命令', async () => {
    const host = page.locator('.library-connection[data-host-id="smoke1"]')
    async function setAccess(value) {
      await page.locator('#libraryHome').click()
      await host.click({ button: 'right' })
      await page.selectOption('#fAgentAccess', value)
      await page.click('#btnSave')
      await host.click()
      await page.locator('#btnSubToggle').click()
    }
    await setAccess('confirm')
    await page.fill('#subInput', '查询服务')
    await page.click('#subSend')
    await page.locator('#subLog .inline-task[data-status="waiting"]').getByRole('button', { name: '取消' }).click()
    await waitFor(async () => (await page.locator('#subLog .msg.bot').last().textContent()).includes('已取消'), '取消结果返回模型')
    await setAccess('full')
    await ask(page, '查询服务')
    await page.locator('#subHide').click()
  })

  await check('快捷切换打开 SFTP、浏览目录并拖入本地文件', async () => {
    await page.locator('.xterm-helper-textarea').press('Control+k')
    await page.locator('#launcherQuery').fill('sftp')
    await page.locator('#launcherQuery').press('Enter')
    await waitFor(async () => page.locator('#filesPanel').getByRole('button', { name: /readme.txt/ }).count(), 'SFTP 列表加载')
    await page.locator('#filesPanel').getByRole('button', { name: /logs/ }).dblclick()
    await waitFor(async () => (await page.getByRole('textbox', { name: '远端路径' }).inputValue()) === '/home/demo/logs', '切换目录')
    const first = path.join(dataDir, 'drag-first.txt')
    const second = path.join(dataDir, 'drag-second.txt')
    fs.writeFileSync(first, 'first')
    fs.writeFileSync(second, 'second')
    const cdp = await page.context().newCDPSession(page)
    try {
      const bounds = await page.locator('.file-table').boundingBox()
      const data = { items: [], files: [first, second], dragOperationsMask: 1 }
      for (const type of ['dragEnter', 'dragOver', 'drop']) {
        await cdp.send('Input.dispatchDragEvent', { type, x: bounds.x + 10, y: bounds.y + 12, data })
      }
      for (const name of [first, second]) {
        await waitFor(async () => {
          const error = await page.locator('#filesPanel .dock-error').allTextContents()
          if (error.length) throw new Error(error.join(' '))
          return page.locator('.transfer-list article', { hasText: path.basename(name) }).getByText(/已完成/).count()
        }, '拖入 ' + path.basename(name), 5000)
      }
    } finally { await cdp.detach() }
    await page.getByRole('button', { name: '关闭远端文件' }).click()
    if (!(await page.locator('.xterm-rows').textContent()).includes('smoke shell ready')) throw new Error('终端被关闭')
    await page.locator('.xterm-helper-textarea').press('Control+Shift+f')
    await page.getByRole('textbox', { name: '在终端中搜索' }).fill('smoke')
    await page.getByRole('textbox', { name: '在终端中搜索' }).press('Escape')
    await page.locator('#btnSubToggle').click()
  })

  await check('同主机分屏，关闭兄弟窗格后保留原终端', async () => {
    await page.locator('#splitMenu').click()
    await page.locator('#split-horizontal').click()
    await waitFor(async () => (await page.locator('.terminal-pane').count()) === 2, '两个终端窗格')
    await waitFor(async () => (await page.locator('.xterm-rows').last().textContent()).includes('smoke shell ready'), '分屏已连接')
    await page.locator('.terminal-pane.active button[title="关闭窗格"]').click()
    await waitFor(async () => (await page.locator('.terminal-pane').count()) === 1, '仅留下原窗格')
    if (!(await page.locator('.xterm-rows').textContent()).includes('smoke shell ready')) throw new Error('原终端丢失')
  })

  await check('断线后原位重连，保留终端滚动历史', async () => {
    const before = await page.locator('.terminal-pane').getAttribute('data-pane-id')
    await page.locator('.xterm-helper-textarea').press('Control+d')
    await waitFor(async () => (await page.locator('#connectionState').textContent()).includes('已断开'), 'SSH 断开')
    await page.getByRole('button', { name: '重新连接' }).click()
    await waitFor(async () => (await page.locator('#connectionState').textContent()).endsWith('已连接'), 'SSH 重连')
    if (await page.locator('.terminal-pane').getAttribute('data-pane-id') !== before) throw new Error('窗格 ID 发生变化')
    await waitFor(async () => (await page.locator('.xterm-rows').textContent()).includes('新的 SSH 会话'), '终端绘制新会话分界')
  })

  await check('新会话弹确认框 -> 新建成功', async () => {
    await page.click('#subNew')
    await waitFor(async () => page.locator('#cfm.on').count(), '确认框出现')
    const msg = await page.locator('#cfmMsg').textContent()
    if (!msg || !msg.includes('不会删除')) throw new Error('确认文案不对: ' + msg)
    await page.click('#cfmOk')
    await waitFor(async () => (await page.locator('#cfm.on').count()) === 0, '确认框关闭')
    await waitFor(async () => (await page.locator('#subLog .msg.me').count()) === 0, '已切到新对话')
  })

  await check('历史会话保留已迁移的旧对话', async () => {
    await openHistory(page)
    const rows = await page.locator('#memList > div').count()
    if (rows < 4 || !(await page.locator('#memList').textContent()).includes('旧版第二段对话')) throw new Error('旧历史没有完整迁移')
    await closeShell(page)
  })

  await check('删除确认框浮在历史会话之上', async () => {
    await openHistory(page)
    await page.locator('#memList .pill', { hasText: '删除' }).first().click()
    await waitFor(async () => page.locator('#cfm.on').count(), '删除确认框出现')
    const z = await page.evaluate(() => [
      Number(getComputedStyle(document.getElementById('cfm')).zIndex),
      Number(getComputedStyle(document.getElementById('memsel')).zIndex),
    ])
    if (!(z[0] > z[1])) throw new Error('确认框层级没有更高: ' + z.join(' vs '))
    await page.click('#cfmCancel')
    await waitFor(async () => (await page.locator('#cfm.on').count()) === 0, '取消后关闭')
    await closeShell(page)
  })

  await check('停止本轮会中断模型请求和后续 SSH 命令', async () => {
    await page.fill('#subInput', '停止模型测试')
    await page.click('#subSend')
    await waitFor(() => heldRequest, '模型请求已发出')
    await page.locator('#subStop').click()
    await waitFor(() => heldRequestClosed, '模型请求已关闭')
    await page.locator('#subSend').waitFor()

    await page.fill('#subInput', '停止命令测试')
    await page.click('#subSend')
    await page.locator('.inline-task[data-status="running"]', { hasText: 'uptime' }).waitFor()
    await page.locator('#subStop').click()
    await page.locator('.inline-task[data-status="cancelled"]', { hasText: 'uptime' }).waitFor()
    await page.locator('#subSend').waitFor()
    if (await page.locator('.inline-task', { hasText: 'free -h' }).count()) throw new Error('停止后仍执行了后续命令')
    if ((await page.locator('#subLog').textContent()).split('已停止本轮。').length !== 3) throw new Error('缺少停止提示')
  })

  await check('监控显示 Linux 指标、切换列表并暂停', async () => {
    await page.locator('#libraryHome').click()
    await page.getByRole('button', { name: '监控', exact: true }).click()
    const monitor = page.getByRole('region', { name: '监控面板' })
    await monitor.getByRole('button', { name: '开始监控' }).click()
    await monitor.getByText('监控中', { exact: true }).waitFor()
    await monitor.getByText(/^2[34]\.\d%$/).waitFor()
    await monitor.getByRole('button', { name: '列表' }).click()
    await monitor.getByRole('searchbox', { name: '搜索监控主机' }).fill('no-match')
    await monitor.getByText('没有匹配的主机。').waitFor()
    await monitor.getByRole('searchbox', { name: '搜索监控主机' }).fill('smoke')
    await monitor.getByRole('button', { name: '暂停监控' }).click()
    await monitor.getByText('已暂停', { exact: true }).waitFor()
    await monitor.getByRole('button', { name: '打开终端' }).click()
    await page.locator('.terminal-pane.is-connected').waitFor()
  })

  await check('重启后恢复分屏布局、手动重连及未完成命令状态', async () => {
    await page.locator('#splitMenu').click()
    await page.locator('#split-vertical').click()
    const splitter = page.getByRole('separator', { name: '调整分屏大小' })
    await splitter.press('ArrowDown')
    const splitRatio = await page.locator('.terminal-split').evaluate((node) => node.style.getPropertyValue('--split'))
    await waitFor(() => {
      const layout = JSON.parse(fs.readFileSync(path.join(dataDir, 'workspace.json'), 'utf8'))
      return layout.tabs[0].tree.ratio === Number.parseFloat(splitRatio)
    }, '分屏布局写入磁盘')
    await browser.close().catch(() => {})
    child.kill()
    await new Promise((r) => setTimeout(r, 1200))
    const historyPath = path.join(dataDir, 'history.json')
    const saved = JSON.parse(fs.readFileSync(historyPath, 'utf8'))
    const host = saved.smoke1
    const conversation = host.convs.find((item) => item.id === host.activeId)
    const tasksPath = path.join(dataDir, 'tasks.json')
    const tasks = JSON.parse(fs.readFileSync(tasksPath, 'utf8'))
    for (const status of ['running', 'waiting']) {
      const task = {
        id: 'restored-' + status, status, hostId: 'smoke1', conversationId: conversation.id,
        sessionId: 'previous-ssh-session', target: 'demo@127.0.0.1:22', command: 'echo ' + status,
        createdAt: Date.now(),
      }
      tasks.push(task)
      // One card was saved, the other represents an event lost during shutdown.
      if (status === 'running') conversation.log.push({ cls: 'task', task })
    }
    conversation.log.push({ cls: 'thinking', text: '思考中…' })
    fs.writeFileSync(historyPath, JSON.stringify(saved))
    fs.writeFileSync(tasksPath, JSON.stringify(tasks))
    child = launchElectron()
    const again = await connect()
    browser = again.browser
    page = again.page
    await waitFor(async () => (await page.locator('.terminal-pane').count()) === 2, '恢复两个窗格')
    if (await page.locator('.terminal-pane.is-connected').count()) throw new Error('重启后自动连接了主机')
    if (await page.locator('.terminal-split.vertical').evaluate((node) => node.style.getPropertyValue('--split')) !== splitRatio) {
      throw new Error('重启后分屏比例变化')
    }
    if (!(await page.locator('.terminal-pane').last().evaluate((node) => node.classList.contains('active')))) {
      throw new Error('重启后未恢复所选窗格')
    }
    await page.locator('.terminal-pane.active').getByRole('button', { name: '重新连接' }).click()
    await waitFor(async () => (await page.locator('#connectionState').textContent()).endsWith('已连接'), '手动重连')
    await page.locator('#btnSubToggle').click()
    for (const status of ['running', 'waiting']) {
      const card = page.locator('.inline-task[data-task-id="restored-' + status + '"][data-status="unknown"]')
      await card.waitFor()
      if (await card.getByRole('button', { name: '确认执行' }).count()) throw new Error('旧命令仍可确认')
    }
    if (await page.locator('#subLog .msg.thinking').count()) throw new Error('残留旧的思考提示')
    await openHistory(page)
    const rows = await page.locator('#memList > div').count()
    if (rows !== 4) throw new Error('重启后历史缺失或重复：' + rows)
    const prefs = JSON.parse(fs.readFileSync(path.join(dataDir, 'settings.json'), 'utf8'))
    if (!prefs.snippets?.some((snippet) => snippet.name === '查看磁盘')) throw new Error('重启后常用命令丢失')
  })

  await browser.close().catch(() => {})
  child.kill()

  console.log('\n通过 ' + pass + ' 条，失败 ' + fail + ' 条')
  if (fail === 0) console.log('测试数据目录：' + dataDir)
  process.exit(fail ? 1 : 0)
}

main().catch((e) => {
  console.error('\n冒烟测试异常退出：', e && e.stack ? e.stack : e)
  process.exit(1)
})
