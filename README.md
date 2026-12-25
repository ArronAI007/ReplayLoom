# ReplayLoom Workbench

> **用户给出目标后，Agent 在隔离环境中执行；系统独立验证结果，展示产物、证据和未完成项，并允许用不同 Agent 重新运行。**

核心不是「让 Pi 在网页里聊天」，而是：

```
Task → Run → Sandbox → Artifact → Evidence → Verdict
```

Pi 位于执行器适配层（`agent-adapters/pi`）与 Sandbox 一侧，是执行与取证组件；**它不决定最终 PASS**。确定性检查器负责证明，Policy Engine 负责产生最终 Verdict，用户负责最终批准。

---

## 整体架构

```mermaid
flowchart TB
    UI["Web UI（Next.js）<br/>任务、产物、证据、结论"]
    API["控制平面（Route Handlers）<br/>任务、契约、重跑"]
    Queue["持久任务状态（SQLite）<br/>队列、状态机、事件、回归库"]
    Adapter["执行器适配层<br/>Pi SDK / Codex / Claude / Custom"]
    Sandbox["隔离执行环境<br/>Local（进程/工作区） / Docker"]
    Verify["独立验证器<br/>验收命令、隐藏测试、重复稳定性、路径策略"]
    Policy["Policy Engine<br/>最终 Verdict：PASS/FAIL/UNKNOWN/REJECTED"]
    Store["产物与证据存储<br/>内容寻址 sha256 + 证据包"]

    UI -->|HTTP / SSE| API
    API --> Queue
    Queue --> Adapter
    Adapter --> Sandbox
    Sandbox --> Verify
    Verify --> Policy
    Policy --> Store
    Store --> API
```

实现位于 pnpm workspace：

```text
apps/
  web/                     Next.js 任务工作台（任务创建、运行页、证据页、回归库）
  worker/                  Worker 进程：领取队列 → 沙箱执行 Agent → 独立验证 → 证据 → Verdict
packages/
  core/                    Task / Run / Artifact / Evidence / Verdict 类型与工具
  contracts/               任务契约校验、隐藏测试归一化、Agent prompt
  policy/                  允许/受保护路径策略 + Policy Engine 最终判定
  task-runtime/            SQLite 状态机、队列、事件、证据/产物/回归库仓储
  agent-adapters/          Pi（@earendil-works/pi-coding-agent SDK）、Codex、Claude、Custom
  sandbox/                 Local 与 Docker 沙箱、干净环境、超时进程组清理
  verifiers/               独立验证：git apply、隐藏测试注入、重复运行、检查证据
  evidence/                证据包 manifest 与可重放脚本
  artifact-store/          内容寻址产物存储（sha256 去重、版本化）
src/replayloom/            Python ReplayLoom CLI（跨 Agent 回归/PR Gate，见 docs/replayloom-cli.md）
```

---

## 当前 MVP：独立验证代码仓库变更

第一版只支持一种任务：

> **对任意 Agent 生成的代码仓库变更进行独立验证。**

任务输入：

- Git 仓库路径与基线提交
- 任务目标
- 模式：`agent`（现场执行 Agent 产出变更）或 `patch`（验证已有候选补丁）
- Agent 配置：`pi` / `codex` / `claude` / `custom`、模型、超时
- 允许修改路径（glob）与受保护路径
- 可见验收命令（确定性检查）
- 隐藏验收测试（文件 + 命令；只注入独立验证工作区，Agent 不可见）
- 每条检查重复运行次数（用于识别不稳定结果）
- 沙箱：`local` 或 `docker`

执行后展示：

- 使用的 Agent 与模型
- 候选 Diff（`patch.diff`）
- 测试与检查结果、重复稳定性
- 被篡改 / 越界项目（路径策略）
- 完整证据包（哈希、日志、轨迹、环境、可重放脚本）
- 结构化结论：`PASS` / `FAIL` / `UNKNOWN` / `REJECTED`
- 用另一个 Agent 重新运行
- 保存到回归库，之后跨 Agent 重跑

### 结论语义

| 结论 | 条件 |
| --- | --- |
| `PASS` | 补丁成功应用；路径策略通过；所有必需检查重复运行结果稳定且全部通过 |
| `FAIL` | Agent 执行失败/超时；补丁无法应用；或存在稳定的必需检查失败 |
| `REJECTED` | 修改了受保护路径或 `allowedPaths` 之外的路径（即使测试通过） |
| `UNKNOWN` | 沙箱/验证器不可用；必需检查结果不稳定；没有可执行的独立检查或证据不足 |

> 只有 Policy Engine（`packages/policy`）产生最终结论；Agent 的输出、自述或轨迹不参与 PASS 判定。

### 独立验证细节

1. **Agent 工作区**：从基线提交重新 `git clone` 到临时目录；隐藏测试不在其中。
2. **候选补丁**：对 Agent 工作区执行 `git add -A && git diff --cached --binary <base>`，得到不依赖 Agent 自述的候选补丁；存储为 `patch.diff`。
3. **验证工作区**：再次从基线提交重新克隆，`git apply` 候选补丁。
4. **路径策略**：用真实变更文件列表对照 `allowedPaths` / `protectedPaths`；隐藏测试路径自动加入 `protectedPaths`。
5. **隐藏验收测试**：在路径策略快照**之后**注入隐藏测试文件（覆盖受保护文件），只存在于独立验证工作区。
6. **确定性检查**：可见验收命令 + 隐藏命令，每条检查重复 `repeat` 次（默认 2）：
   - 全部通过 → 稳定通过
   - 全部失败 → 稳定失败
   - 通过/失败混合 → `UNKNOWN`（不稳定）
7. **证据落盘**：日志、补丁、验证报告、隐藏测试清单、环境信息、可重放脚本、证据包 manifest 全部按 sha256 存入内容寻址目录。

### 证据包（产物）

每次运行在 `.data/artifacts/sha256/` 下保存（按哈希去重）：

- `prompt.md`、`agent-stdout.log`、`agent-stderr.log`
- `trajectory.jsonl`（Pi SDK 结构化事件轨迹）
- `patch.diff`
- `verify-*.log`（每条检查每次重复的完整输出）
- `verification-report.json`
- `hidden-tests.json`（隐藏测试文件哈希与内容，仅任务所有者可见）
- `environment.json`（基线、Agent、沙箱、镜像、Node 版本等）
- `replay.sh`（复现步骤：基线提交、补丁、隐藏测试哈希、验收命令）
- `evidence-bundle.json`（任务契约哈希、结论、全部产物哈希、检查与策略清单）

---

## 快速开始

要求：Node.js >= 22.19（使用内置 `node:sqlite`；Pi SDK 要求 Node >= 22.19），Python >= 3.11（仅 ReplayLoom CLI 使用）。

```bash
# 安装 workspace 依赖（Pi SDK、Next.js、Tailwind、Vitest 等）
pnpm install --ignore-scripts

# 同时启动 Web（http://localhost:3000）和 Worker（轮询 SQLite 队列）
pnpm dev
```

也可以分开启动：

```bash
pnpm dev:web
pnpm dev:worker
```

只处理当前队列后退出（可用于 CI/脚本）：

```bash
pnpm worker:once
```

本地数据默认位于仓库根目录 `.data/`：

```text
.data/
  workbench.sqlite          # 任务、运行、事件、产物、证据、回归库
  artifacts/sha256/xx/<hash> # 内容寻址产物
  work/                     # 运行期临时工作区（完成后清理）
```

可用 `WORKBENCH_DATA_DIR=/path/to/data` 覆盖；Web 与 Worker 必须指向同一目录。

### 使用方式

1. 打开 http://localhost:3000
2. 在「创建任务」填写目标、Git 仓库路径、基线提交、允许修改路径、验收命令
3. 确认 Worker 已启动，任务会进入队列并被领取执行
4. 在任务运行页查看时间线、证据清单、产物预览、结论与未完成项
5. 选择另一个 Agent / 模型重新运行，或把失败运行保存到回归库

无需前端也可以直接调用 API：

```bash
curl -sS -X POST http://localhost:3000/api/tasks \
  -H 'content-type: application/json' \
  -d '{
    "title": "示例：验证基线可运行",
    "goal": "确认仓库可以运行，并输出 Node 版本",
    "repo": { "path": "/absolute/path/to/repo", "baseCommit": "HEAD" },
    "agent": { "adapter": "pi" },
    "allowedPaths": ["**"],
    "acceptance": {
      "commands": [{ "name": "node-version", "command": ["node", "--version"] }],
      "repeat": 2
    }
  }'
```

创建成功返回 `{ task, runId }`；打开 `/tasks/<taskId>?run=<runId>` 查看。

### Pi Agent 端

`agent-adapters/pi` 直接使用 `@earendil-works/pi-coding-agent` SDK
（`src/replayloom/agent/pi_runner.mjs` + `src/replayloom/pi_bridge.py`）：

- 每个任务/运行使用 in-memory `SessionManager`，不读写用户持久化会话
- 以沙箱工作区为 `cwd` 执行 `session.prompt()`
- 结构化事件写入 `trajectory.jsonl`（`agent_start` / `tool_execution_*` / `message_end` / `agent_settled` 等）
- `stopReason !== "stop"` 时以非零退出码结束，Worker 判为 Agent 执行失败
- 支持 `--model provider/model[:thinking]`、`--thinking`、`--tools` 等参数
- 认证与模型配置沿用 Pi（`~/.pi/agent`，或在 Docker 模式下只读挂载）

Node 依赖由根目录 `package.json` / `package-lock.json` 锁定为
`@earendil-works/pi-coding-agent@1.11.0`。

### 沙箱

| 沙箱 | 说明 |
| --- | --- |
| `local`（默认） | 每次从基线重新克隆临时工作区；Agent/验证器使用独立进程、干净环境变量（验证阶段不传模型凭证）、进程组超时清理。**不是 OS/网络级隔离**。 |
| `docker` | Agent 容器可访问模型网络并挂载工作区/产物/Pi 配置；验证容器使用 `--network none` 且不注入 Agent 凭证；通过 `WORKBENCH_SANDBOX=docker` 或任务 `environment.sandbox` 开启。 |

任务可通过 `environment.image` / `environment.verifierImage` 指定镜像；Docker 不可用时运行不会给 PASS，而是记录 `UNKNOWN` 与不可用原因。

---

## 权限、审批与安全边界

- **权限**：MVP 通过任务契约的 `allowedPaths` / `protectedPaths` 与 `REJECTED` 结论强制路径边界；更高风险的审批队列（删除/发布/凭证使用等）属于后续路线图。
- **隐藏测试**：只注入独立验证工作区；不会写入 Worker 创建的 Agent 工作区；修改隐藏测试所在路径会被策略拒绝。
- **凭证**：验证阶段不传递模型/Agent 认证环境变量；产物与环境快照不记录环境变量值。
- **敏感内容**：prompt、Agent 日志与轨迹按原文保存，捕获/提交任务前请确认不含敏感信息。
- **Network**：`local` 模式不做网络隔离；需要强隔离时使用 `docker` 模式。

---

## 开发与测试

```bash
pnpm test          # Vitest：策略、产物存储、契约校验、Worker 完整流程
pnpm typecheck     # 各 workspace 包 TypeScript 检查
pnpm build         # Next.js 生产构建
python3 -m pytest -q   # Python ReplayLoom CLI 测试（跨 Agent 回归 / PR Gate）
```

Vitest 覆盖：

- `PASS`：Agent 变更通过可见验收 + 隐藏测试；证据包哈希、轨迹、重放脚本完整
- `FAIL`：确定性检查失败；Agent 非零退出/超时；补丁无法应用
- `REJECTED`：越界路径；篡改受保护隐藏测试路径
- `UNKNOWN`：重复运行不稳定；沙箱不可用
- 补丁验证模式；用不同 Agent 重跑；保存回归用例并跨 Agent 回归重跑
- 契约校验、策略 glob、Policy Engine 判定、内容寻址存储去重

---

## 后续路线图

- 审批队列与预算强制（当前 `budgetUsd` 仅记录/展示；超时可强制）
- Docker 镜像构建/预置依赖、远程执行器与 Browser Worker（Playwright/截图/录像）
- 更多任务类型：文档/数据处理、浏览器任务、MCP 连接器
- Pi Durable 长任务与崩溃恢复、并发 Worker 池
- 多用户工作区、OIDC/RBAC、团队策略
- 证据页增强：Diff 高亮、浏览器网络请求、引用来源
- 与 Python ReplayLoom 回归库/PR Gate 的统一导入导出

---

## 相关文档

- [ReplayLoom CLI（跨 Agent 回归 / PR Gate / Pi SDK runner 说明）](docs/replayloom-cli.md)
