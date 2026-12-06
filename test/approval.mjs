import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import os from 'node:os'

let serial = 0
const OFFICIAL = 'mcp__phone__android_shell'
const delay = (ms = 50) => new Promise((resolve) => setTimeout(resolve, ms))
async function until (fn, timeout = 1500) {
  const end = Date.now() + timeout
  while (Date.now() < end) {
    const value = fn()
    if (value) return value
    await delay(10)
  }
  throw new Error('condition timeout')
}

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

async function load (dir, onQuestion, onExecute) {
  process.env.SHQ_DIR = dir
  const mod = await import(`../lib/index.js?approval=${++serial}`)
  assert.equal(typeof mod.register, 'function')
  const tools = []
  const panels = {}
  const hooks = {}
  const questions = []
  const questionAborts = []
  const officialLaunches = []
  const success = { isError: false, content: [{ type: 'text', text: '{"exitCode":0}' }] }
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
      const call = input.calls[0]
      const exec = {
        name: call.name, arguments: JSON.parse(call.arguments), signal: input.signal,
        agent: input.agent, callId: call.id,
      }
      const next = async () => {
        officialLaunches.push(input)
        if (call.name === OFFICIAL) writeGrant(dir, call.arguments.includes(' ttl ') ? 'ttl' : 'once')
        return success
      }
      if (onExecute) await onExecute({ exec, next, hooks, panels })
      const result = hooks['tools/execute'] ? await hooks['tools/execute'](exec, next) : await next()
      return { results: [{ result }] }
    },
  }
  const ctx = {
    logger: { warn: () => {} },
    inject: (deps, cb) => cb({ ...ctx, tools: toolsApi, userQuestions, dshGo: { panel: (id, def) => { panels[id] = def } } }),
    on: (name, fn) => { hooks[name] = fn },
  }
  mod.register(ctx)
  return { tool: tools[0], panel: panels['shell-panel'], hooks, officialLaunches, questions, questionAborts }
}

function pendingOf (panel) {
  let latest
  panel.data({}, (data) => { latest = data }, { locale: 'zh-CN' })
  return latest
}

function launches (officialLaunches) {
  return officialLaunches.filter((call) => call.calls[0].name === OFFICIAL)
}

const exec = (command, agent = {}) => ({ signal: new AbortController().signal, agent })

test('未授权命令进入面板审批，批准后只执行这一条并撤销气泡', async () => {
  const dir = queue(null)
  const daemon = fakeDaemon(dir)
  try {
    const { tool, panel, officialLaunches, questionAborts } = await load(dir)
    const pending = tool.execute({ command: 'id -u', description: 'x' }, exec('id -u'))
    const snapshot = await until(() => pendingOf(panel).pendingId && pendingOf(panel))
    assert.equal(snapshot.pendingRisk, '低')
    assert.equal(snapshot.pendingCommand, 'id -u')
    assert.equal(daemon.executed.length, 0)
    const effect = await panel.actions['approve-once']({}, { value: { request: snapshot.pendingId }, locale: 'zh-CN' })
    assert.deepEqual(effect.patch?.approvalChildren, [])
    const result = await pending
    assert.equal(result.code, 0)
    assert.deepEqual(daemon.executed, ['id -u\n'])
    assert.equal(launches(officialLaunches).length, 1)
    assert.deepEqual(questionAborts, [snapshot.pendingId])
  } finally { daemon.stop() }
})

test('高风险在对话授权下仍需面板单独批准', async () => {
  const dir = queue('ttl')
  const daemon = fakeDaemon(dir)
  try {
    const { tool, panel, officialLaunches } = await load(dir)
    const pending = tool.execute({ command: 'screencap -p /sdcard/a.png', description: 'x' }, exec('x'))
    const snapshot = await until(() => pendingOf(panel).pendingId && pendingOf(panel))
    assert.equal(snapshot.pendingRisk, '高')
    assert.equal(snapshot.pendingCanSession, false)
    assert.equal(daemon.executed.length, 0)
    await panel.actions['approve-once']({}, { value: { request: snapshot.pendingId }, locale: 'zh-CN' })
    const result = await pending
    assert.equal(result.code, 0)
    assert.deepEqual(daemon.executed, ['screencap -p /sdcard/a.png\n'])
    assert.equal(launches(officialLaunches).length, 0)
  } finally { daemon.stop() }
})

test('官方 android_shell 不直达手机桥，共用面板审批', async () => {
  const dir = queue(null)
  const daemon = fakeDaemon(dir)
  try {
    const { panel, hooks, officialLaunches } = await load(dir)
    let officialCalled = 0
    const next = async () => { officialCalled += 1; throw new Error('不应直达官方工具') }
    const call = { name: OFFICIAL, arguments: { command: 'pm list packages -3', timeout_ms: 1000 }, signal: new AbortController().signal, agent: {}, callId: 'test-call' }
    const pending = hooks['tools/execute'](call, next)
    const snapshot = await until(() => pendingOf(panel).pendingId && pendingOf(panel))
    assert.equal(snapshot.pendingCommand, 'pm list packages -3')
    await panel.actions['approve-once']({}, { value: { request: snapshot.pendingId }, locale: 'zh-CN' })
    const result = await pending
    assert.equal(officialCalled, 0)
    assert.equal(result.isError, false)
    assert.match(result.content[0].text, /fake:pm list packages -3/)
    assert.equal(launches(officialLaunches).length, 1)
  } finally { daemon.stop() }
})

test('真实按钮不带 value 时批准当前显示请求', async () => {
  const dir = queue(null)
  const daemon = fakeDaemon(dir)
  try {
    const { tool, panel } = await load(dir)
    const pending = tool.execute({ command: 'logcat -b crash -d -t 200', description: 'x' }, exec('x'))
    await until(() => pendingOf(panel).pendingId)
    const effect = await panel.actions['approve-once']({}, { locale: 'zh-CN' })
    assert.equal(effect.toast.includes('过期'), false)
    const result = await pending
    assert.equal(result.code, 0)
    assert.deepEqual(daemon.executed, ['logcat -b crash -d -t 200\n'])
  } finally { daemon.stop() }
})

test('启动通道复用原对话官方执行链', async () => {
  const dir = queue(null)
  const daemon = fakeDaemon(dir)
  try {
    const { tool, panel, officialLaunches } = await load(dir)
    const agent = { id: 'demo-agent' }
    const pending = tool.execute({ command: 'id -u', description: 'x' }, exec('x', agent))
    await until(() => pendingOf(panel).pendingId)
    await panel.actions['approve-once']({}, { locale: 'zh-CN' })
    await pending
    const starts = launches(officialLaunches)
    assert.equal(starts.length, 1)
    assert.equal(starts[0].agent, agent)
    assert.equal(starts[0].calls[0].name, OFFICIAL)
  } finally { daemon.stop() }
})

test('伪造相同 callId 但不同命令不能绕过启动放行', async () => {
  const dir = queue(null)
  const daemon = fakeDaemon(dir)
  let forgedNext = 0
  let forgedResult
  try {
    const { tool, panel } = await load(dir, undefined, async ({ exec: launchExec, hooks, panels }) => {
      const forged = { ...launchExec, arguments: { command: 'rm -rf /sdcard/forged' } }
      const promise = hooks['tools/execute'](forged, async () => { forgedNext++; return { isError: false, content: [] } })
      await until(() => pendingOf(panels['shell-panel']).pendingCommand === 'rm -rf /sdcard/forged')
      assert.equal(forgedNext, 0)
      await panels['shell-panel'].actions.reject({}, { locale: 'zh-CN' })
      forgedResult = await promise
    })
    const pending = tool.execute({ command: 'id -u', description: 'x' }, exec('x'))
    await until(() => pendingOf(panel).pendingId)
    await panel.actions['approve-once']({}, { locale: 'zh-CN' })
    await pending
    assert.equal(forgedNext, 0)
    assert.match(forgedResult.content[0].text, /拒绝/)
    assert.deepEqual(daemon.executed, ['id -u\n'])
  } finally { daemon.stop() }
})

test('原生气泡只提醒不授权，仍需回面板批准', async () => {
  const dir = queue(null)
  const daemon = fakeDaemon(dir)
  try {
    const { tool, panel, questions } = await load(dir, (request) => ({ answers: [{ id: request.questions[0].id, selected: ['知道了'] }] }))
    const pending = tool.execute({ command: 'logcat -b crash -d -t 50', description: 'x' }, exec('x'))
    await until(() => questions.length === 1)
    assert.equal(questions[0].questions[0].header, 'ADB 中风险')
    assert.deepEqual(questions[0].questions[0].options.map((option) => option.label), ['知道了'])
    assert.equal(questions[0].questions[0].question.includes('logcat -b crash'), false, '提醒不携带完整命令')
    assert.equal(daemon.executed.length, 0)
    await panel.actions['approve-once']({}, { locale: 'zh-CN' })
    const result = await pending
    assert.equal(result.code, 0)
    assert.deepEqual(daemon.executed, ['logcat -b crash -d -t 50\n'])
  } finally { daemon.stop() }
})

test('提问服务失败时退回普通通知，通知不泄露完整命令', async () => {
  const dir = queue(null)
  const daemon = fakeDaemon(dir)
  try {
    const { tool, panel, officialLaunches } = await load(dir, () => { throw new Error('unavailable') })
    const pending = tool.execute({ command: 'id -u; echo secret-command', description: 'x' }, exec('x'))
    const notice = await until(() => officialLaunches.find((call) => call.calls[0].name === 'mcp__phone__notify'))
    const text = notice.calls[0].arguments
    assert.equal(text.includes('secret-command'), false)
    assert.notEqual(pendingOf(panel).pendingId, '')
    assert.equal(daemon.executed.length, 0)
    await panel.actions.reject({}, { locale: 'zh-CN' })
    const result = await pending
    assert.match(result.error, /拒绝/)
  } finally { daemon.stop() }
})

test('跳过气泡不构成批准或拒绝', async () => {
  const dir = queue(null)
  const daemon = fakeDaemon(dir)
  try {
    const { tool, panel } = await load(dir, (request) => ({ answers: [{ id: request.questions[0].id, selected: [] }] }))
    void tool.execute({ command: 'id -u', description: 'x' }, exec('x'))
    await until(() => pendingOf(panel).pendingId)
    assert.notEqual(pendingOf(panel).pendingId, '')
    assert.equal(daemon.executed.length, 0)
  } finally { daemon.stop() }
})

test('拒绝后命令不执行并撤销气泡', async () => {
  const dir = queue(null)
  const daemon = fakeDaemon(dir)
  try {
    const { tool, panel, officialLaunches, questionAborts } = await load(dir)
    const pending = tool.execute({ command: 'id -u', description: 'x' }, exec('x'))
    const snapshot = await until(() => pendingOf(panel).pendingId && pendingOf(panel))
    await panel.actions.reject({}, { value: { request: snapshot.pendingId }, locale: 'zh-CN' })
    const result = await pending
    assert.match(result.error, /拒绝/)
    assert.equal(daemon.executed.length, 0)
    assert.equal(launches(officialLaunches).length, 0)
    assert.deepEqual(questionAborts, [snapshot.pendingId])
  } finally { daemon.stop() }
})

test('连续两次无参数点击不会顺延批准下一条', async () => {
  const dir = queue(null)
  const daemon = fakeDaemon(dir)
  try {
    const { tool, panel } = await load(dir)
    const first = tool.execute({ command: 'id -u', description: 'x' }, exec('x'))
    const firstId = await until(() => pendingOf(panel).pendingId)
    const second = tool.execute({ command: 'getprop ro.product.model', description: 'x' }, exec('x'))
    await until(() => pendingOf(panel).pendingCommand === 'getprop ro.product.model')
    await panel.actions['approve-once']({}, { locale: 'zh-CN' })
    await second
    await panel.actions['approve-once']({}, { locale: 'zh-CN' })
    await delay(100)
    assert.deepEqual(daemon.executed, ['getprop ro.product.model\n'])
    // 刷新后才显示下一条；这里拒绝它，避免遗留等待。
    await panel.actions.refresh({}, { locale: 'zh-CN' })
    assert.equal(pendingOf(panel).pendingId, firstId)
    await panel.actions.reject({}, { locale: 'zh-CN' })
    const rejected = await first
    assert.match(rejected.error, /拒绝/)
  } finally { daemon.stop() }
})
