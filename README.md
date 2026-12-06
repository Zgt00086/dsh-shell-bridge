# Shell 桥（dsh-go 本地插件 local-shizuku-bridge）

dsh-go 手机原生插件：借 Shizuku 提供 **uid=2000(shell)** 的 Android 命令通道。`adb_shell` 和官方 `mcp__phone__android_shell` **共用同一个面板审批**，不经过批准就不会执行。

不是 root：读不到别的 App 私有数据（`/data/data`），也改不了系统分区。

- 代码目录：`~/.dsh/dsh-go/plugins/local-shizuku-bridge/`
- 安装：`dsh plugin --profile web add ~/.dsh/dsh-go/plugins/local-shizuku-bridge`
- 装完或更新后重启一次引擎

## 这次怎么用

1. AI 调用 `adb_shell` 或官方 `android_shell`。
2. 插件显示待审批命令的**原文、来源、低/中/高风险和原因**，原调用暂时等待。
3. 打开底部「插件」→ **Shell 桥**：
   - **仅批准此条**：只执行面板里这一条；没有通道时先启动单次通道。
   - **对话内允许**：启动 30 分钟对话通道；低/中风险可直接执行，高风险仍会逐条问你。
   - **拒绝**：原调用收到拒绝结果，命令不会执行。
4. 执行结果直接返回原对话，**不需要把任何授权文字手动发到聊天里**。

审批不自动过期：会一直等到你批准、拒绝，或取消原对话。需要启动通道时，插件复用原对话的官方工具链，因此确认窗属于当前会话；它只负责拉起守护，不是绕过面板执行业务命令。

## 官方工具为什么不会再绕过

插件在 DSH 的 `tools/execute` 分发层拦截 `mcp__phone__android_shell`，与 `adb_shell` 调用同一个 `executeCommand()`：

- 未授权：进入面板审批，**不会调用官方工具的 `next()`**。
- 已批准：命令走 Shell 桥队列，不触发 App 的逐条原生 shell 确认。
- 对话授权下的高风险：仍然进入面板逐条审批。

其他手机操控工具（读屏、打开应用等）不受影响。卸载本插件并重启引擎后，官方 `android_shell` 恢复原行为。

## 授权模型

通道本体是 `/sdcard/Download/DSH-Go/shq/` 下的 `sh` 守护，由面板批准后经 Shizuku 拉起。

| 状态 | 怎么来 | 能跑几条 |
|---|---|---|
| 未授权（默认） | 没有守护 | 0；命令只进入待审批，不会执行 |
| 单次 | `sh daemon.sh once` | 1 条，跑完守护退出 |
| 本次对话 | `sh daemon.sh ttl 1800` | 30 分钟内低/中风险；高风险仍逐条批准 |

有待审批命令时，点「仅批准此条 / 对话内允许」会自动启动所需通道，不用预先启动。点「关闭通道」写入 `status/stop`，约 1 秒停止。

## 风险分级

关键词匹配，用于提醒，不是沙箱。

| 等级 | 默认行为 | 例子 |
|---|---|---|
| 低 | 有通道时直接跑；无通道时进面板 | `id` `getprop` `ls` `df` `dumpsys battery` `pm list packages` `cmd wifi status` |
| 中 | 同低风险，但提示可能读到隐私 | `logcat` `dumpsys activity/window/package` 读存储、`pm install`、`am start` |
| 高 | 永远需要面板逐条批准 | `rm` `pm uninstall/clear` `settings put` `am force-stop` `screencap` `input` `curl/wget/nc` `su` `chmod` `content`/`sqlite3` `kill`/`reboot`/`date -s` |

判断口径：能不能改（写）、能不能看到你的东西（读全盘 / 截屏 / 日志）、能不能拿出去（联网）。

## 工具与显示

`adb_shell(command, description, timeout_ms)`：

```
[ADB·uid2000 · exit 0]
设备 <型号> · Android 17 · SDK 37
```

调用行带等级：`ADB·[低] getprop ro.product.model`。迷你结果卡同时带等级和原因。

## 后台提醒

有待审批命令时会同时走两条提醒通道：

- DSH 原生「向你提问」通知；
- 宠物悬浮气泡（只有「知道了」，不授予权限）。

**唯一批准/拒绝入口：主界面侧边栏 → 插件 → Shell 桥。** 通知和气泡只负责提醒，且不携带完整命令；在气泡里点「知道了」不会执行命令。面板处理后，关联气泡会撤销。

需要在系统里允许 DSH Go 通知；宠物气泡还需要在 `设置 › 宠物` 打开 **App 外显示**。原生提问服务不可用时退回普通系统通知。灵动岛是否展示由系统与 App 的手机操控功能决定，插件不直接控制。

## 审计

- `/sdcard/Download/DSH-Go/shq/log`：每条已执行命令一行 `<时间戳> <请求 id> <退出码> <命令前 80 字节>`。
- 被拒绝或仍在等待的命令不会进入执行日志。
- 面板「时间 / 命令」显示最近 5 条，失败带 `✕`。

## 目录结构

```
/sdcard/Download/DSH-Go/shq/
├── daemon.sh   守护脚本（插件加载时自动重写）
├── in/         待执行请求 *.sh
├── out/        输出，只保留最近 20 个
├── status/     alive 心跳 · mode 模式与到期 · pid · stop 停止标记 · busy
└── log         审计
```

环境变量 `SHQ_DIR` 可换根目录（测试用）。`bin/shq` 是命令行辅助工具：`shq 'id -u'`；没有已启动通道时返回 126，它本身不发起审批。

## 已知限制

- 风险分级是关键词匹配，拼字符串可能绕过；真正的授权闸是“没有守护就没有执行者 + 官方工具统一接管”。
- 启动守护依赖 App 手机桥；手机桥被别的手机操作占用时，启动会失败，需要稍后重试。
- 重启手机、关掉 Shizuku shell 或通道到期后，需要重新启动。
- 每条命令约 1 秒队列延迟；单条命令没有独立硬超时，挂住的命令会堵住后续队列。
- 审计摘要按 80 字节截断，中文可能切成半个字。

## 开发

```sh
node test/smoke.mjs           # 36 项：授权、风险、面板数据、守护脚本
node --test test/approval.mjs # 9 项：面板直批、高风险单批、官方接管、无参数按钮、官方链启动、气泡仅提醒、失败回退、跳过、拒绝
node ~/.dsh/skills/dsh-go-plugin/kit/bin/check.mjs . --load
```

启动通过 DSH 工具系统调用官方 `android_shell`，携带原对话的 Agent 身份；插件在分发层只为这次启动调用放行，普通命令仍统一进入面板审批。
