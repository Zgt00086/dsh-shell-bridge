// DSH Go 原生插件：Shell 桥（面板审批 + 官方 android_shell 统一接管）
// 守护只在用户批准时存在：once 跑一条即退出，ttl 到点退出。
// adb_shell 与 mcp__phone__android_shell 都走同一条审批和队列，不再各管各的。
import fs from 'node:fs'
import path from 'node:path'
import { randomUUID } from 'node:crypto'

export const name = 'local-shizuku-bridge'

const AUTHOR = 'Dainric'
const PLUGIN_VERSION = '1.2.1'
const BASE = process.env.SHQ_DIR || '/sdcard/Download/DSH-Go/shq'
const IN = path.join(BASE, 'in')
const OUT = path.join(BASE, 'out')
const ST = path.join(BASE, 'status')
const LOG = path.join(BASE, 'log')
const DAEMON = path.join(BASE, 'daemon.sh')
const MODE_FILE = path.join(ST, 'mode')
const STOP_FILE = path.join(ST, 'stop')
const ALIVE_MAX = 15
const OFFICIAL_SHELL = 'mcp__phone__android_shell'

const DAEMON_SRC = `#!/system/bin/sh
# shq 守护 v2 — 只在用户批准时存在
Q=\${SHQ_DIR:-/sdcard/Download/DSH-Go/shq}
MODE=\${1:-once}
TTL=\${2:-0}
mkdir -p "$Q/in" "$Q/out" "$Q/status" 2>/dev/null
NOW=$(date +%s)
if [ "$MODE" = "ttl" ]; then EXPIRE=$((NOW + TTL)); else EXPIRE=$((NOW + 900)); fi
echo $$ > "$Q/status/pid"
echo "$MODE $EXPIRE $NOW" > "$Q/status/mode"
rm -f "$Q/status/stop"
echo "$NOW start $MODE $EXPIRE" >> "$Q/log"
ls -t "$Q"/out/*.out 2>/dev/null | tail -n +21 | while read -r old; do rm -f "$old"; done
i=0
BROKE=""
while :; do
  i=$((i + 1))
  NOW=$(date +%s)
  if [ -f "$Q/status/stop" ]; then rm -f "$Q/status/stop"; BROKE="stop"; break; fi
  if [ "$MODE" = "ttl" ] && [ "$NOW" -gt "$EXPIRE" ]; then BROKE="ttl"; break; fi
  if [ $((i % 3)) -eq 1 ]; then echo "$NOW" > "$Q/status/alive"; fi
  for f in "$Q"/in/*.sh; do
    [ -f "$f" ] || continue
    id=\${f##*/}
    id=\${id%.sh}
    CMD=$(head -c 80 "$f" 2>/dev/null | tr '\\n\\t' '  ')
    echo "$id" > "$Q/status/busy"
    sh "$f" > "$Q/out/$id.out" 2>&1
    C=$?
    echo $C > "$Q/status/$id.code"
    rm -f "$f" "$Q/status/busy"
    echo "$(date +%s) $id $C $CMD" >> "$Q/log"
    if [ "$MODE" = "once" ]; then BROKE="once"; break 2; fi
  done
  sleep 1
done
rm -f "$Q/status/pid" "$Q/status/mode" "$Q/status/alive"
echo "$(date +%s) exit $BROKE" >> "$Q/log"
exit 0
`

const PROBE = [
  'echo "U=$(id -u)"',
  'echo "UN=$(id -un)"',
  'echo "M=$(getprop ro.product.model)"',
  'echo "R=$(getprop ro.build.version.release)"',
  'echo "S=$(getprop ro.build.version.sdk)"',
].join('; ')

const STATS = { count: 0, fail: 0 }
const PENDING = new Map()
const launchCalls = new Map()
let requestSerial = 0
let renderedPendingId = ''
let panelConsumed = false
let toolService
let questionService
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))

// 顺序有意义：只读服务查询先豁免，其余高危规则优先。
const RISK_RULES = [
  { level: 'low', reason: '查询系统服务状态', test: /\b(cmd|svc)\s+\w+\s+(status|list|get|query|info|help)\b/i },
  { level: 'high', reason: '删文件', test: /\brm\b|\bshred\b|\btruncate\b/i },
  { level: 'high', reason: '卸载/清应用数据/改应用权限', test: /\bpm\s+(uninstall|clear|disable-user|disable|grant|revoke|hide)\b/i },
  { level: 'high', reason: '改系统设置', test: /\bsettings\s+(put|delete|reset)\b/i },
  { level: 'high', reason: '强停应用或发系统广播', test: /\bam\s+(force-stop|kill|broadcast)\b/i },
  { level: 'high', reason: '截屏/录屏，可能拍到隐私', test: /\bscreencap\b|\bscreenrecord\b/i },
  { level: 'high', reason: '模拟点击或注入输入事件', test: /\binput\b|\bsendevent\b/i },
  { level: 'high', reason: '改网络/系统服务状态', test: /\b(cmd|svc)\s+(wifi|telephony|connectivity|bluetooth|netstats|netpolicy)\b/i },
  { level: 'high', reason: '可能把数据发到外部网络', test: /\b(curl|wget|nc|ncat|scp|sftp|ftp|ssh)\b/i },
  { level: 'high', reason: '直接写块设备或重挂载', test: /\bdd\b|\bmkfs\b|remount/i },
  { level: 'high', reason: '尝试提权', test: /(^|[\s;&|])su([\s;&|]|$)|\bmagisk\b/i },
  { level: 'high', reason: '改文件权限或安全策略', test: /\bchmod\b|\bchown\b|\bsetenforce\b/i },
  { level: 'high', reason: '读写应用数据或系统数据库', test: /\bcontent\s+(query|delete|insert|update)\b|\bsqlite3\b/i },
  { level: 'high', reason: '杀进程/改时间/重启', test: /\bkill\b|\bpkill\b|\bdate\s+-s\b|\breboot\b|\bshutdown\b/i },
  { level: 'medium', reason: '安装应用', test: /\bpm\s+(install|install-\w+)\b/i },
  { level: 'medium', reason: '启动应用 / 自动化脚本', test: /\bam\s+start\b|\bmonkey\b/i },
  { level: 'medium', reason: '读日志或界面状态，可能含隐私', test: /\blogcat\b|\bdumpsys\s+(activity|window|package|media_session|usage|notification)/i },
  { level: 'medium', reason: '读/打包你的存储文件', test: /\b(cat|tar|cp|zip|base64|split)\b[^;|]*?\/(sdcard|storage\/emulated)[^;|]*?\b(DCIM|Download|Documents|Pictures|Movies|Music|Android)\b/i },
  { level: 'medium', reason: '触发媒体/服务动作', test: /\bmedia\b|\bcmd\s+media_session\b/i },
]
const RISK_NAME = { high: '高', medium: '中', low: '低' }

function classify (command) {
  const text = String(command || '')
  for (const rule of RISK_RULES) if (rule.test.test(text)) return { level: rule.level, reason: rule.reason }
  return { level: 'low', reason: '只读查询或常规命令' }
}

function readText (file) {
  try { return fs.readFileSync(file, 'utf8').trim() } catch { return '' }
}

function aliveAge () {
  const t = Number(readText(path.join(ST, 'alive')))
  if (!Number.isFinite(t) || t <= 0) return null
  return Math.max(0, Math.floor(Date.now() / 1000) - t)
}

function grant () {
  const age = aliveAge()
  if (age === null || age > ALIVE_MAX) return { ok: false, reason: 'offline', scope: null, left: 0 }
  const [mode, expireRaw] = readText(MODE_FILE).split(/\s+/)
  const expire = Number(expireRaw) || 0
  if (mode !== 'once' && mode !== 'ttl') return { ok: false, reason: 'offline', scope: null, left: 0 }
  const now = Math.floor(Date.now() / 1000)
  if (expire > 0 && now > expire) return { ok: false, reason: 'expired', scope: mode, left: 0 }
  return { ok: true, reason: '', scope: mode, left: Math.max(0, expire - now) }
}

function queuePending () {
  try { return fs.readdirSync(IN).filter((f) => f.endsWith('.sh')).length } catch { return 0 }
}

function recentRuns (limit = 5) {
  const rows = []
  for (const line of readText(LOG).split('\n').slice(-limit * 3)) {
    const m = line.match(/^(\d{10}) (\S+) ([0-9]+) ?(.*)$/)
    if (!m) continue
    const time = new Date(Number(m[1]) * 1000).toTimeString().slice(0, 5)
    rows.push([time, (m[3] === '0' ? '' : '✕ ') + (m[4] || m[2]).slice(0, 15)])
  }
  return rows.length ? rows.slice(-limit) : null
}

function ensureDirs () {
  for (const dir of [BASE, IN, OUT, ST]) fs.mkdirSync(dir, { recursive: true })
}

function ensureDaemonScript () {
  ensureDirs()
  try {
    if (readText(DAEMON) !== DAEMON_SRC.trim()) fs.writeFileSync(DAEMON, DAEMON_SRC)
  } catch {}
}

async function runShell (command, timeoutMs = 20000, signal) {
  if (!grant().ok) throw new Error('通道未启动或授权已过期')
  ensureDirs()
  const id = `req-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`
  const tmp = path.join(IN, `.${id}.tmp`)
  const request = path.join(IN, `${id}.sh`)
  fs.writeFileSync(tmp, `${command}\n`)
  fs.renameSync(tmp, request)
  const codeFile = path.join(ST, `${id}.code`)
  const outFile = path.join(OUT, `${id}.out`)
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    if (signal?.aborted) {
      try { fs.rmSync(request, { force: true }) } catch {}
      throw new Error('已取消')
    }
    if (fs.existsSync(codeFile)) {
      const code = Number(readText(codeFile)) || 0
      const output = (() => { try { return fs.readFileSync(outFile, 'utf8').trimEnd() } catch { return '' } })()
      try { fs.rmSync(outFile, { force: true }); fs.rmSync(codeFile, { force: true }) } catch {}
      return { code, output }
    }
    await sleep(100)
  }
  try { fs.rmSync(request, { force: true }) } catch {}
  throw new Error('命令执行超时')
}

// 面板点击后，复用原对话的官方工具链启动，确保确认窗属于当前会话。
async function startChannel (scope, record) {
  ensureDaemonScript()
  if (!toolService) throw new Error('工具服务还没就绪，请稍后重试')
  const args = scope === 'ttl' ? 'ttl 1800' : 'once'
  const command = `cd ${BASE}; rm -f status/stop; (setsid nohup sh daemon.sh ${args} >/dev/null 2>&1 &); sleep 2; echo "pid=$(cat status/pid 2>/dev/null)"`
  const callId = randomUUID()
  launchCalls.set(callId, { command, agent: record.agent })
  let batch
  try {
    batch = await toolService.execute({
      calls: [{ id: callId, name: OFFICIAL_SHELL, arguments: JSON.stringify({ command, timeout_ms: 60000 }) }],
      ...(record.agent ? { agent: record.agent } : {}),
      signal: record.signal,
    })
  } finally {
    launchCalls.delete(callId)
  }
  const result = batch.results[0]?.result
  const text = (result?.content || []).map((item) => item.text || '').join('\n').trim()
  if (result?.isError) throw new Error(text || '启动通道被拒绝')
  let detail = {}
  try { detail = JSON.parse(text) } catch {}
  if (detail.exitCode !== undefined && detail.exitCode !== 0) throw new Error(text || `启动失败（${detail.exitCode}）`)
  const deadline = Date.now() + 10000
  while (Date.now() < deadline) {
    if (grant().ok) return
    await sleep(200)
  }
  throw new Error('通道没有心跳，启动未生效')
}

async function stopForReplace () {
  if (!grant().ok) return
  ensureDirs()
  fs.writeFileSync(STOP_FILE, '1')
  const deadline = Date.now() + 5000
  while (Date.now() < deadline && grant().ok) await sleep(200)
}

function resultOf (started, value) {
  return {
    online: value.code !== undefined && value.code !== null ? true : grant().ok,
    code: value.code ?? null,
    output: value.output || '',
    elapsed_ms: Date.now() - started,
    ...(value.error ? { error: value.error } : {}),
  }
}

async function notifyFallback (record) {
  if (!toolService) return
  const count = [...PENDING.values()].filter((item) => item.status === 'pending').length
  try {
    await toolService.execute({
      calls: [{
        id: `shell-bridge-notify-${record.id}`,
        name: 'mcp__phone__notify',
        arguments: JSON.stringify({
          title: `Shell 桥 · ${RISK_NAME[record.risk.level]}风险待审批`,
          text: `${count} 条命令等待批准；打开 DSH Go 的 Shell 桥面板处理`,
        }),
      }],
      ...(record.agent ? { agent: record.agent } : {}),
      signal: record.signal,
    })
  } catch {}
}

// 复用 App 的提问通知和宠物气泡，但只提醒；唯一授权入口是 Shell 桥面板。
async function presentApprovalQuestion (record) {
  if (!questionService || !record.agent) { await notifyFallback(record); return }
  try {
    await questionService.ask({
      questions: [{
        id: record.id,
        header: `ADB ${RISK_NAME[record.risk.level]}风险`,
        question: `有 ${RISK_NAME[record.risk.level]}风险命令等待审批。\n风险原因：${record.risk.reason}\n\n请回主界面，打开侧边栏的 Shell 桥面板查看完整命令并处理。这里仅作提醒。`,
        options: [{ label: '知道了', description: '仅收起提醒，不授予权限' }],
      }],
      agent: record.agent,
      signal: record.questionController.signal,
      wait: { callId: record.id },
    })
    // 不读取回答作为许可；气泡无论点什么都只承担提醒。
  } catch {
    if (record.status === 'pending') await notifyFallback(record)
  }
}

// 所有命令（包括官方 android_shell）都从这里进入审批。
async function executeCommand (command, timeoutMs, exec, source) {
  const started = Date.now()
  const signal = exec?.signal
  const risk = classify(command)
  const g = grant()
  if (g.ok && !(risk.level === 'high' && g.scope === 'ttl')) {
    try {
      const { code, output } = await runShell(command, timeoutMs, signal)
      return resultOf(started, { code, output })
    } catch (error) {
      return resultOf(started, { error: String(error?.message || error) })
    }
  }
  return new Promise((resolve) => {
    const id = `approval-${Date.now()}-${++requestSerial}`
    const record = {
      id, command, risk, source, timeoutMs, signal, agent: exec?.agent, resolve, started,
      questionController: new AbortController(),
      status: 'pending', createdAt: Date.now(), output: '',
    }
    const settle = (value, status) => {
      if (record.status !== 'pending' && record.status !== 'approved') return
      signal?.removeEventListener('abort', record.aborted)
      record.questionController.abort()
      if (renderedPendingId === record.id) panelConsumed = true
      record.status = status
      record.output = value.error || value.output || ''
      resolve(resultOf(started, value))
    }
    record.settle = settle
    record.aborted = () => settle({ error: '已取消' }, 'error')
    // 审批不自动过期：等用户批准、拒绝，或取消原对话。
    signal?.addEventListener('abort', record.aborted, { once: true })
    PENDING.set(id, record)
    renderedPendingId = id
    panelConsumed = false
    void presentApprovalQuestion(record)
    if (PENDING.size > 20) {
      const oldest = [...PENDING.values()].find((item) => !['pending', 'approved'].includes(item.status))
      if (oldest) PENDING.delete(oldest.id)
    }
  })
}

function approveRequest (id, scope) {
  // App 的字符串 action 不带 event.value；面板始终只展示最新一条，直接取它
  const record = PENDING.get(id || renderedPendingId)
  if (!record || record.status !== 'pending') return { toast: '当前没有等待批准的命令', patch: pendingSnapshot() }
  if (scope === 'ttl' && record.risk.level === 'high') {
    return { toast: '高风险只能逐条批准，不能整段放行', refresh: true }
  }
  record.status = 'approved'
  if (renderedPendingId === record.id) panelConsumed = true
  void (async () => {
    try {
      if (scope === 'ttl' && grant().scope === 'once') await stopForReplace()
      if (!grant().ok) await startChannel(scope, record)
      const { code, output } = await runShell(record.command, record.timeoutMs, record.signal)
      record.settle({ code, output }, 'done')
    } catch (error) {
      record.settle({ error: String(error?.message || error) }, 'error')
    }
  })()
  return { toast: '已批准，正在执行这一条', patch: pendingSnapshot() }
}

function rejectRequest (id) {
  const record = PENDING.get(id || renderedPendingId)
  if (!record || record.status !== 'pending') return { toast: '当前没有等待处理的命令', patch: pendingSnapshot() }
  record.settle({ error: '用户拒绝了这条命令' }, 'rejected')
  return { toast: '已拒绝，命令没有执行', patch: pendingSnapshot() }
}

function pendingSnapshot () {
  const list = [...PENDING.values()].filter((item) => item.status === 'pending')
  let latest
  if (!panelConsumed) {
    latest = PENDING.get(renderedPendingId)
    if (latest?.status !== 'pending') {
      latest = list.at(-1)
      renderedPendingId = latest?.id || ''
    }
  }
  const approvalChildren = latest ? [
    { type: 'text', text: `待审批 · ${latest.source}`, style: { weight: 'bold' } },
    { type: 'text', text: latest.command },
    { type: 'row', children: [
      { type: 'metric', label: '风险', value: RISK_NAME[latest.risk.level] },
      { type: 'metric', label: '待批数量', value: String(list.length) },
    ] },
    { type: 'text', text: latest.risk.reason, tone: 'muted' },
    { type: 'actions', items: [
      { label: '仅批准此条', action: 'approve-once' },
      { label: '对话内允许', action: 'approve-session' },
      { label: '拒绝', action: 'reject' },
    ] },
  ] : []
  return {
    pendingId: latest?.id || '',
    pendingTitle: latest ? `待审批 · ${latest.source}` : '待审批 · 无',
    pendingCommand: latest?.command || '（当前没有等待批准的命令）',
    pendingRisk: latest ? RISK_NAME[latest.risk.level] : '—',
    pendingReason: latest?.risk.reason || '—',
    pendingCanSession: latest ? latest.risk.level !== 'high' : true,
    pendingCount: String(list.length),
    approvalChildren,
  }
}

function readKV (output, keys) {
  const out = {}
  for (const line of String(output || '').split('\n')) {
    const m = line.match(/^([A-Z]+)=(.*)$/)
    if (m && keys.includes(m[1])) out[m[1]] = m[2].trim()
  }
  return out
}

function grantLabel (en, g) {
  if (!g.ok) return g.reason === 'expired' ? (en ? 'Expired' : '已过期') : (en ? 'Not granted' : '未授权')
  return g.scope === 'once' ? (en ? 'One command' : '单次') : (en ? 'This conversation' : '本次对话')
}

function grantLeft (en, g) {
  if (!g.ok) return '—'
  if (g.scope === 'once') return en ? '1 command' : '1 条'
  return `${Math.floor(g.left / 60)}${en ? 'm' : ' 分'}`
}

function localChecks (en) {
  const g = grant()
  const dirs = [BASE, IN, OUT, ST].every((d) => fs.existsSync(d))
  const age = aliveAge()
  return [
    { title: '队列目录', subtitle: dirs ? 'in / out / status 齐全' : '缺目录', tone: dirs ? 'good' : 'bad' },
    { title: '授权', subtitle: grantLabel(en, g), tone: g.ok ? 'good' : 'bad' },
    { title: '心跳', subtitle: age === null ? '从未收到' : `${age}s 前`, tone: age !== null && age <= ALIVE_MAX ? 'good' : 'bad' },
    { title: '守护脚本', subtitle: fs.existsSync(DAEMON) ? '在' : '缺（启动时重写）', tone: fs.existsSync(DAEMON) ? 'good' : 'warn' },
    { title: '官方 android_shell', subtitle: '已接管，必须走本面板审批', tone: 'good' },
    { title: '高危特征', subtitle: 'rm · pm uninstall · settings put · input · screencap · curl', tone: 'info' },
  ]
}

function baseSnapshot (en) {
  const g = grant()
  const pending = pendingSnapshot()
  const highPending = pending.pendingId && pending.pendingRisk === '高'
  return {
    state: g.ok ? (en ? 'Granted' : '已授权') : (g.reason === 'expired' ? '已过期' : '未授权'),
    stateTone: g.ok ? 'good' : 'warn',
    uid: '—', model: '—', system: '—',
    grant: grantLabel(en, g), grantLeft: grantLeft(en, g),
    riskText: highPending
      ? `风险：高 —— ${pending.pendingReason}；请核对命令原文，只批准这一条`
      : g.ok
        ? (g.scope === 'once' ? '风险：低—中 —— 只跑一条；但一条也够删文件、卸 App' : `风险：中 —— 剩 ${Math.floor(g.left / 60)} 分钟；高风险仍会逐条请你批准`)
        : '风险：无 —— 未授权，守护不存在；命令会先在下方等你批准',
    riskTone: highPending ? 'bad' : g.ok ? 'warn' : 'good',
    pid: readText(path.join(ST, 'pid')) || '—',
    queue: String(queuePending()), count: String(STATS.count), fail: String(STATS.fail),
    failTone: STATS.fail > 0 ? 'bad' : undefined,
    info: [
      ['授权范围', grantLabel(en, g)],
      ['官方 android_shell', '已接管，不会绕过本面板'],
      ['队列', BASE],
      ['插件版本', PLUGIN_VERSION],
    ],
    recent: recentRuns() || [['—', '还没有执行']],
    checks: localChecks(en),
    note: pending.pendingId
      ? '批准前不会执行；点「仅批准此条」后结果会返回给原对话'
      : '没有待审批命令。高风险命令即使已有对话授权，也会逐条问你',
    noteTone: pending.pendingId ? 'warn' : 'info',
    ...pending,
  }
}

function detailSnapshot (en, info) {
  return {
    ...baseSnapshot(en),
    uid: info.U || '—', model: info.M || '—',
    system: info.R ? `${info.R}${info.S ? ` (SDK ${info.S})` : ''}` : '—',
    info: [
      ['运行身份', `${info.UN || 'shell'} · uid ${info.U || '—'}`],
      ['官方 android_shell', '已接管，不会绕过本面板'],
      ['队列', BASE], ['插件版本', PLUGIN_VERSION],
    ],
  }
}

function miniCard (args, value) {
  try {
    const risk = classify(args?.command)
    const head = String(value.output || '').trim().split('\n')[0].slice(0, 46)
    const failed = Boolean(value.error) || value.code !== 0
    const text = value.error
      ? `ADB·uid2000 · [${RISK_NAME[risk.level]}·${risk.reason}] ${String(value.error).slice(0, 50)}`
      : `ADB·uid2000 · [${RISK_NAME[risk.level]}·${risk.reason}] exit ${value.code} · ${head || '（无输出）'}`
    return { 'dsh-go/view': { type: 'callout', text, tone: failed ? 'warn' : 'info' } }
  } catch { return {} }
}

function defineShellTool () {
  return {
    name: 'adb_shell',
    description: '以 Android shell（uid=2000，不是 root）执行命令。未授权或高风险需要单独批准时，本调用会等待，并把命令原文、风险等级和原因放进 Shell 桥面板；请提醒用户打开面板点「仅批准此条」或「对话内允许」，不要往输入框塞授权话，也不要改用官方 android_shell 绕过。用户拒绝前不要重复发起同一命令。',
    parameters: {
      type: 'object', additionalProperties: false,
      properties: {
        command: { type: 'string', description: '交给设备端 sh 的完整命令，多行用 ; 或换行连接。' },
        description: { type: 'string', description: '一句话说明这条命令做什么。' },
        timeout_ms: { type: 'integer', description: '命令执行等待毫秒数，默认 20000，最大 600000；审批会一直等到批准、拒绝或取消。' },
      },
      required: ['command', 'description'],
    },
    output: {
      schema: {
        type: 'object', additionalProperties: false,
        properties: {
          online: { type: 'boolean' },
          code: { oneOf: [{ type: 'integer' }, { type: 'null' }] },
          output: { type: 'string' }, elapsed_ms: { type: 'integer' }, error: { type: 'string' },
        },
        required: ['online', 'code', 'output', 'elapsed_ms'],
      },
      render: (_args, value) => [{
        type: 'text',
        text: value.error ? `[ADB·uid2000] ${value.error}` : `[ADB·uid2000 · exit ${value.code}]\n${value.output}`,
      }],
      presentationMeta: (args, value) => miniCard(args, value),
    },
    timeoutMs: 610000,
    presentCall: (args) => ({
      card: 'generic', kind: 'execute',
      title: `ADB·[${RISK_NAME[classify(args?.command).level]}] ${String(args?.command || '').replace(/\s+/g, ' ').trim().slice(0, 70) || '手机 shell'}`,
    }),
    async execute (args, exec) {
      const command = typeof args?.command === 'string' ? args.command.trim() : ''
      if (!command) return { online: grant().ok, code: null, output: '', elapsed_ms: 0, error: 'command 不能为空' }
      if (command.length > 8192) return { online: grant().ok, code: null, output: '', elapsed_ms: 0, error: 'command 太长（上限 8192 字节）' }
      let timeoutMs = 20000
      if (args?.timeout_ms !== undefined && args?.timeout_ms !== null && args?.timeout_ms !== '') {
        const value = Number(args.timeout_ms)
        if (!Number.isFinite(value) || value <= 0) return { online: grant().ok, code: null, output: '', elapsed_ms: 0, error: 'timeout_ms 必须是正整数' }
        timeoutMs = Math.min(Math.round(value), 600000)
      }
      const result = await executeCommand(command, timeoutMs, exec, 'adb_shell')
      if (result.online) {
        STATS.count += 1
        if (result.code !== 0 || result.error) STATS.fail += 1
      }
      return result
    },
  }
}

function officialResult (args, value) {
  const text = value.error
    ? `[ADB·uid2000] ${value.error}`
    : `[ADB·uid2000 · exit ${value.code}]\n${value.output}`
  const base = {
    content: [{ type: 'text', text }],
    meta: miniCard(args, value),
  }
  return value.error
    ? { ...base, isError: true, error: { message: value.error } }
    : { ...base, isError: false, value: { content: [{ type: 'text', text }] } }
}

export function register (ctx) {
  try { ensureDaemonScript() } catch {}

  ctx.inject(['tools'], (ctx) => {
    toolService = ctx.tools
    try { ctx.tools.register(defineShellTool()) } catch (error) {
      ctx.logger?.warn?.('local-shizuku-bridge: adb_shell 工具注册失败：', error)
    }
  })
  ctx.inject(['userQuestions'], (ctx) => { questionService = ctx.userQuestions })

  // 普通官方命令绝不 next()；仅面板批准后的启动调用放行到官方确认链。
  ctx.on?.('tools/execute', async (exec, next) => {
    if (exec.name !== OFFICIAL_SHELL) return next()
    if (launchCalls.get(exec.callId)?.command === exec.arguments?.command
      && launchCalls.get(exec.callId)?.agent === exec.agent) return next()
    const args = exec.arguments || {}
    const command = typeof args.command === 'string' ? args.command.trim() : ''
    if (!command) return officialResult(args, { code: null, output: '', error: 'command 不能为空', elapsed_ms: 0 })
    const timeoutMs = Math.min(Math.max(Number(args.timeout_ms) || 30000, 100), 60000)
    const value = await executeCommand(command, timeoutMs, exec, '官方 android_shell')
    return officialResult(args, value)
  })

  ctx.inject(['dshGo'], (ctx) => {
    ctx.dshGo.panel('shell-panel', {
      view: () => ({
        v: 2, type: 'stack', accent: 'teal', title: 'Shell 桥',
        children: [
          { type: 'callout', text: { $: 'data.riskText' }, tone: { $: 'data.riskTone' } },
          { type: 'stack', children: { $: 'data.approvalChildren' } },
          { type: 'row', children: [
            { type: 'metric', label: '状态', value: { $: 'data.state' }, tone: { $: 'data.stateTone' } },
            { type: 'metric', label: '授权范围', value: { $: 'data.grant' } },
          ] },
          { type: 'row', children: [
            { type: 'metric', label: '剩余', value: { $: 'data.grantLeft' } },
            { type: 'metric', label: '守护 PID', value: { $: 'data.pid' } },
          ] },
          { type: 'row', children: [
            { type: 'metric', label: '身份', value: { $: 'data.uid' }, caption: 'uid' },
            { type: 'metric', label: '设备', value: { $: 'data.model' } },
          ] },
          { type: 'keyValue', items: { $: 'data.info' } },
          { type: 'table', columns: ['时间', '命令'], rows: { $: 'data.recent' } },
          { type: 'list', items: { $: 'data.checks' } },
          { type: 'callout', text: { $: 'data.note' }, tone: { $: 'data.noteTone' } },
          { type: 'actions', items: [
            { label: '刷新', action: 'refresh' },
            { label: '自检', action: 'selfcheck' },
          ] },
          { type: 'confirm', id: 'stop', confirmLabel: '关闭通道', cancelLabel: '取消' },
        ],
      }),
      data: (scope, emit, caps) => {
        const en = String(caps?.locale || '').startsWith('en')
        emit(baseSnapshot(en))
        const g = grant()
        // 有待审批命令时不在后台插入探测，保持「下一条执行的就是你批准的那条」
        if (!g.ok || g.scope !== 'ttl' || pendingSnapshot().pendingId) return
        runShell(PROBE, 15000)
          .then(({ code, output }) => {
            if (code !== 0) throw new Error(`exit ${code}`)
            emit(detailSnapshot(en, readKV(output, ['U', 'UN', 'M', 'R', 'S'])))
          })
          .catch(() => emit(baseSnapshot(en)))
      },
      actions: {
        refresh: () => {
          renderedPendingId = ''
          panelConsumed = false
          return { refresh: true }
        },
        'approve-once': (_scope, event) => approveRequest(event?.value?.request, 'once'),
        'approve-session': (_scope, event) => {
          if (!pendingSnapshot().pendingCanSession) return { toast: '高风险只能逐条批准', refresh: true }
          return approveRequest(event?.value?.request, 'ttl')
        },
        reject: (_scope, event) => rejectRequest(event?.value?.request),
        selfcheck: () => {
          const checks = localChecks(false)
          const bad = checks.filter((c) => c.tone === 'bad').length
          const ok = checks.filter((c) => c.tone === 'good').length
          return { toast: bad ? `${ok}/${checks.length} 项正常，${bad} 项有问题` : `${ok}/${checks.length} 项正常`, patch: { checks } }
        },
        stop: (_scope, event) => {
          if (!event?.value?.confirmed) return {}
          if (!grant().ok) return { toast: '通道本来就没跑', refresh: true }
          ensureDirs()
          fs.writeFileSync(STOP_FILE, '1')
          return { toast: '停止标记已写入，约 1 秒生效', refresh: true }
        },
      },
    })
  })
}

export function apply (ctx) {
  register(ctx)
}
