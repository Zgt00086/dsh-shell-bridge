import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import os from 'node:os'

let serial = 0

function queue (mode) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'shq-approval-'))
  for (const sub of ['in', 'out', 'status']) fs.mkdirSync(path.join(dir, sub), { recursive: true })
  if (mode) writeGrant(dir, mode)
  return dir
}

function writeGrant (dir, mode) {
  const now = Math.floor(Date.now() / 1000)
  const expire = now + (mode === 'ttl' ? 1800 : 900)
  fs.writeFileSync(path.join(dir, 'status', 'mode'), `${mode} ${expire} ${now}\n`)
  fs.writeFileSync(path.join(dir, 'status', 'alive'), `${now}\n`)
  fs.writeFileSync(path.join(dir, 'status', 'pid'), '4242\n')
}

function fakeDaemon (dir) {
  const executed = []
  const timer = setInterval(() => {
    for (const file of fs.readdirSync(path.join(dir, 'in'))) {
      if (!file.endsWith('.sh')) continue
      const id = file.slice(0, -3)
      const command = fs.readFileSync(path.join(dir, 'in', file), 'utf8')
      executed.push(command)
      fs.writeFileSync(path.join(dir, 'out', `${id}.out`), `fake:${command.trim()}\n`)
      fs.writeFileSync(path.join(dir, 'status', `${id}.code`), '0\n')
      fs.rmSync(path.join(dir, 'in', file))
    }
  }, 15)
  return { executed, stop: () => clearInterval(timer) }
}

async function load (dir, onQuestion) {
  process.env.SHQ_DIR = dir
  const mod = await import(`../lib/index.js?approval=${++serial}`)
  assert.equal(typeof mod.register, 'function', '插件应导出可注入手机桥的 register()')
  const tools = []
  const panels = {}
  const hooks = {}
  const ctx = {
    logger: { warn: () => {} },
    inject: (deps, cb) => cb({
      ...ctx,
      tools: toolsApi,
      userQuestions,
      dshGo: { panel: (id, def) => { panels[id] = def } },
    }),
    on: (name, fn) => { hooks[name] = fn },
  }
  const launches = []
  const officialLaunches = []
  const questions = []
  const questionAborts = []
  const userQuestions = {
    ask: async (request) => {
      questions.push(request)
      request.signal?.addEventListener('abort', () => questionAborts.push(request.questions[0].id), { once: true })
      if (onQuestion) return onQuestion(request)
      return new Promise(() => {})
    },
  }
  const toolsApi = {
    register: (tool) => tools.push(tool),
    guard: (fn) => { hooks.guard = fn },
    execute: async (input) => {
      officialLaunches.push(input)
      if (input.calls[0].name === 'mcp__phone__android_shell') {
        writeGrant(dir, input.calls[0].arguments.includes(' ttl ') ? 'ttl' : 'once')
      }
      return { results: [{ result: { isError: false, content: [{ type: 'text', text: '{"exitCode":0}' }] } }] }
    },
  }
  const phoneShell = async (command) => {
    launches.push(command)
    writeGrant(dir, command.includes(' ttl ') ? 'ttl' : 'once')
    return { ok: true, text: 'pid=4242' }
  }
  mod.register(ctx, { phoneShell })
  return { tool: tools[0], panel: panels['shell-panel'], hooks, launches, officialLaunches, questions, questionAborts }
}

function pendingOf (panel) {
  let latest
  panel.data({}, (data) => { latest = data }, { locale: 'zh-CN' })
  return latest
}

test('未授权命令进入面板审批，批准后只执行这一条', async () => {
  const dir = queue(null)
  const daemon = fakeDaemon(dir)
  try {
    const { tool, panel, officialLaunches, questionAborts } = await load(dir)
    const pending = tool.execute({ command: 'id -u', description: 'x' }, { signal: new AbortController().signal, agent: {} })
    await new Promise((resolve) => setTimeout(resolve, 50))
    const snapshot = pendingOf(panel)
    assert.equal(snapshot.pendingRisk, '低')
    assert.equal(snapshot.pendingCommand, 'id -u')
    assert.equal(daemon.executed.length, 0)
    const effect = await panel.actions['approve-once']({}, { value: { request: snapshot.pendingId }, locale: 'zh-CN' })
    assert.equal(effect.toast.includes('批准'), true)
    assert.deepEqual(effect.patch?.approvalChildren, [], '批准后整组审批卡片立即移除')
    const result = await pending
    assert.equal(result.code, 0)
    assert.match(result.output, /fake:id -u/)
    assert.deepEqual(daemon.executed, ['id -u\n'])
    assert.deepEqual(questionAborts, [snapshot.pendingId], '处理后应撤销关联提问')
    assert.equal(officialLaunches.length, 1)
    assert.match(officialLaunches[0].calls[0].arguments, /daemon\.sh once/)
  } finally { daemon.stop() }
})

test('高风险在对话授权下仍需面板单独批准', async () => {
  const dir = queue('ttl')
  const daemon = fakeDaemon(dir)
  try {
    const { tool, panel, launches, questions } = await load(dir)
    const pending = tool.execute({ command: 'screencap -p /sdcard/a.png', description: 'x' }, { signal: new AbortController().signal, agent: {} })
    await new Promise((resolve) => setTimeout(resolve, 50))
    const snapshot = pendingOf(panel)
    assert.equal(snapshot.pendingRisk, '高')
    assert.equal(snapshot.pendingCanSession, false)
    assert.equal(daemon.executed.length, 0)
    await panel.actions['approve-once']({}, { value: { request: snapshot.pendingId }, locale: 'zh-CN' })
    const result = await pending
    assert.equal(result.code, 0)
    assert.deepEqual(daemon.executed, ['screencap -p /sdcard/a.png\n'])
    assert.equal(launches.length, 0, '已有对话通道时不应重复拉起')
  } finally { daemon.stop() }
})

test('官方 android_shell 不直达手机桥，共用面板审批', async () => {
  const dir = queue(null)
  const daemon = fakeDaemon(dir)
  try {
    const { panel, hooks, officialLaunches } = await load(dir)
    let officialCalled = 0
    const next = async () => { officialCalled += 1; throw new Error('不应直达官方工具') }
    const exec = {
      name: 'mcp__phone__android_shell',
      arguments: { command: 'pm list packages -3', timeout_ms: 1000 },
      signal: new AbortController().signal,
      agent: {},
      callId: 'test-call',
    }
    const pending = hooks['tools/execute'](exec, next)
    await new Promise((resolve) => setTimeout(resolve, 50))
    const snapshot = pendingOf(panel)
    assert.equal(snapshot.pendingCommand, 'pm list packages -3')
    await panel.actions['approve-once']({}, { value: { request: snapshot.pendingId }, locale: 'zh-CN' })
    const result = await pending
    assert.equal(officialCalled, 0)
    assert.equal(result.isError, false)
    assert.match(result.content[0].text, /fake:pm list packages -3/)
    assert.equal(officialLaunches.length, 1)
  } finally { daemon.stop() }
})

test('真实按钮不带 value 时也批准当前显示的请求', async () => {
  const dir = queue(null)
  const daemon = fakeDaemon(dir)
  try {
    const { tool, panel } = await load(dir)
    const pending = tool.execute({ command: 'logcat -b crash -d -t 200', description: 'x' }, { signal: new AbortController().signal, agent: {} })
    await new Promise((resolve) => setTimeout(resolve, 50))
    // App 的字符串 action 不会附送 event.value；此前这里被误报成“已过期”
    const effect = await panel.actions['approve-once']({}, { locale: 'zh-CN' })
    assert.equal(effect.toast.includes('过期'), false, effect.toast)
    const result = await pending
    assert.equal(result.code, 0)
    assert.deepEqual(daemon.executed, ['logcat -b crash -d -t 200\n'])
  } finally { daemon.stop() }
})

test('启动通道复用原对话官方执行链，不走裸手机桥', async () => {
  const dir = queue(null)
  const daemon = fakeDaemon(dir)
  try {
    const { tool, panel, launches, officialLaunches } = await load(dir)
    const agent = { id: 'demo-agent' }
    const pending = tool.execute({ command: 'id -u', description: 'x' }, { signal: new AbortController().signal, agent })
    await new Promise((resolve) => setTimeout(resolve, 50))
    const snapshot = pendingOf(panel)
    await panel.actions['approve-once']({}, { value: { request: snapshot.pendingId }, locale: 'zh-CN' })
    await pending
    assert.equal(officialLaunches.length, 1)
    assert.equal(officialLaunches[0].agent, agent)
    assert.equal(officialLaunches[0].calls[0].name, 'mcp__phone__android_shell')
    assert.equal(launches.length, 0)
  } finally { daemon.stop() }
})

test('原生气泡只提醒不授权，仍需回面板批准', async () => {
  const dir = queue(null)
  const daemon = fakeDaemon(dir)
  try {
    const { tool, panel, questions } = await load(dir, (request) => ({
      answers: [{ id: request.questions[0].id, selected: ['知道了'] }],
    }))
    const pending = tool.execute(
      { command: 'logcat -b crash -d -t 50', description: 'x' },
      { signal: new AbortController().signal, agent: {} },
    )
    await new Promise((resolve) => setTimeout(resolve, 60))
    assert.equal(questions.length, 1, '应创建原生气泡提醒')
    assert.equal(questions[0].questions[0].header, 'ADB 中风险')
    assert.deepEqual(questions[0].questions[0].options.map((option) => option.label), ['知道了'])
    assert.equal(daemon.executed.length, 0, '气泡回答后仍不执行')
    const snapshot = pendingOf(panel)
    await panel.actions['approve-once']({}, { value: { request: snapshot.pendingId }, locale: 'zh-CN' })
    const result = await pending
    assert.equal(result.code, 0)
    assert.deepEqual(daemon.executed, ['logcat -b crash -d -t 50\n'])
  } finally { daemon.stop() }
})

test('提问服务失败时退回普通通知，审批继续等待', async () => {
  const dir = queue(null)
  const daemon = fakeDaemon(dir)
  try {
    const { tool, panel, officialLaunches } = await load(dir, () => { throw new Error('unavailable') })
    const pending = tool.execute(
      { command: 'id -u', description: 'x' },
      { signal: new AbortController().signal, agent: {} },
    )
    await new Promise((resolve) => setTimeout(resolve, 70))
    assert.equal(officialLaunches.some((call) => call.calls[0].name === 'mcp__phone__notify'), true)
    assert.notEqual(pendingOf(panel).pendingId, '')
    assert.equal(daemon.executed.length, 0)
    await panel.actions.reject({}, { locale: 'zh-CN' })
    const result = await pending
    assert.match(result.error, /拒绝/)
  } finally { daemon.stop() }
})

test('跳过提问不构成批准或拒绝', async () => {
  const dir = queue(null)
  const daemon = fakeDaemon(dir)
  try {
    const { tool, panel } = await load(dir, (request) => ({
      answers: [{ id: request.questions[0].id, selected: [] }],
    }))
    void tool.execute(
      { command: 'id -u', description: 'x' },
      { signal: new AbortController().signal, agent: {} },
    )
    await new Promise((resolve) => setTimeout(resolve, 70))
    assert.notEqual(pendingOf(panel).pendingId, '')
    assert.equal(daemon.executed.length, 0)
  } finally { daemon.stop() }
})

test('拒绝后命令不执行，也不启动通道', async () => {
  const dir = queue(null)
  const daemon = fakeDaemon(dir)
  try {
    const { tool, panel, launches } = await load(dir)
    const pending = tool.execute({ command: 'id -u', description: 'x' }, { signal: new AbortController().signal, agent: {} })
    await new Promise((resolve) => setTimeout(resolve, 50))
    const snapshot = pendingOf(panel)
    await panel.actions.reject({}, { value: { request: snapshot.pendingId }, locale: 'zh-CN' })
    const result = await pending
    assert.match(result.error, /拒绝/)
    assert.equal(daemon.executed.length, 0)
    assert.equal(launches.length, 0)
  } finally { daemon.stop() }
})
