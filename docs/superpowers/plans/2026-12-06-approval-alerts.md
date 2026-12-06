# Shell 桥后台审批提醒 Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use subagent-driven-development (recommended) or executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** 待审批命令在后台时，通过 DSH 原生提问通知与宠物气泡提醒，并与 Shell 桥面板共享同一次批准结果。

**Architecture:** 新待审批仍进入现有 `PENDING` 队列；额外通过 `userQuestions` 创建纯提醒气泡（只有「知道了」）。唯一批准/拒绝入口是 Shell 桥面板的 `approveRequest` / `rejectRequest`。提问服务失败时退回 `mcp__phone__notify`，仍失败则仅保留面板。

> Scope revision（用户明确确认）：系统通知和宠物气泡都要，但都只提醒；授权只在侧边栏 Shell 桥面板。

**Tech Stack:** dsh-go 本地插件、Node.js ESM、Cordis `userQuestions` / `tools` 服务、node:test。

**Spec:** `docs/superpowers/specs/2026-12-06-approval-alerts-design.md`

## Global Constraints

- 不修改 App 源码，不新造悬浮窗，不直接控制灵动岛。
- 高风险不提供对话级放行。
- 跳过、空白回答和服务异常均不构成批准。
- 审批不自动过期；任一入口处理后，另一入口失效且命令至多执行一次。
- 普通锁屏通知不包含完整命令。

## Review Focus

- 同一请求被面板和提问卡同时点击：只允许第一次，`test/approval.mjs` 增加重复处理断言。
- 用户跳过或自定义无关文本：继续等待，`test/approval.mjs` 增加跳过断言。
- 提问服务不可用：普通通知回退且面板可继续，`test/approval.mjs` 增加服务失败断言。
- 高风险：提问卡无对话选项，`test/approval.mjs` 断言选项内容。
- 处理后卡片残留：断言取消关联提问且面板 `approvalChildren=[]`。

---

### Task 1: 原生提问与系统通知联动

**Files:**
- Modify: `lib/index.js`
- Test: `test/approval.mjs`

**Interfaces:**
- Consumes: `PENDING` 记录中的 `id/command/risk/agent/signal`；现有 `approveRequest(id, scope)`、`rejectRequest(id)`。
- Produces: `presentApprovalQuestion(record)`；`questionService`（`ctx.userQuestions`）；`notifyFallback(record)`。

- [ ] **Step 1: 写失败测试**

新增 fake `userQuestions.ask(request)`，验证待审批生成 `ADB 中风险` 提问，选项含「仅批准此条 / 对话内允许（30 分钟） / 拒绝」；模拟选择「仅批准此条」后原 `adb_shell` 调用成功且只执行一次。

- [ ] **Step 2: 运行确认失败**

Run: `node --test test/approval.mjs`
Expected: 新增测试因尚未创建提问而失败。

- [ ] **Step 3: 最小实现联动**

在 `register()` 注入 `userQuestions`；新待审批调用 `presentApprovalQuestion(record)`，用 `userQuestions.ask({ questions, agent, signal, wait: { callId: record.id } })`。根据选项调用现有审批函数；空选择不处理。服务不可用时用 `toolService.execute()` 调 `mcp__phone__notify`，正文只写风险、待批数量与「打开 Shell 桥处理」。

- [ ] **Step 4: 运行确认通过**

Run: `node --test test/approval.mjs`
Expected: 全部通过。

- [ ] **Step 5: Commit**

```bash
git add lib/index.js test/approval.mjs
git commit -m "feat: 待审批接入原生提问通知与宠物气泡"
```

### Task 2: 双入口去重、失效与完整验收

**Files:**
- Modify: `lib/index.js`
- Test: `test/approval.mjs`
- Modify: `README.md`

**Interfaces:**
- Consumes: Task 1 的 `presentApprovalQuestion()` 与现有 `record.settle()`。
- Produces: 每个请求独立的 `questionController`，用于处理后撤销关联提问。

- [ ] **Step 1: 写失败测试**

覆盖：高风险无「对话内允许」；空选择继续等待；面板先处理后提问回答不重复执行；提问服务抛错时调用普通通知；处理后 `approvalChildren=[]` 且提问收到取消信号。

- [ ] **Step 2: 运行确认失败**

Run: `node --test test/approval.mjs`
Expected: 新断言按各自缺失行为失败。

- [ ] **Step 3: 最小实现去重和取消**

为记录增加独立 `AbortController`；提问使用其 signal，`settle()` 中 abort。现有状态检查继续作为唯一执行闸；服务异常只记录并回退，不改变待审批状态。

- [ ] **Step 4: 全量验证与插件检查**

Run: `node test/smoke.mjs && node --test test/approval.mjs && node ~/.dsh/skills/dsh-go-plugin/kit/bin/check.mjs . --load`
Expected: 36 项基础检查、全部审批测试通过，检查器无错误。

- [ ] **Step 5: 更新说明并 Commit**

README 写明通知/宠物气泡入口与所需 App 设置。提交后部署到 `~/.dsh/dsh-go/plugins/local-shizuku-bridge/`，重启引擎，用一条只读命令演示：聊天提问卡、宠物气泡、Shell 桥面板三个可见入口。

```bash
git add lib/index.js test/approval.mjs README.md
git commit -m "fix: 审批双入口去重并在处理后撤销提醒"
```
