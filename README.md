# ReplayLoom

**把线上/真实任务中的 Agent 失败，变成可重放、可确定性验证、可拦截 PR 的回归用例。**

> 线上或真实任务失败 → 捕获输入、环境和产物 → 转成回归用例 → 在干净环境重放 Pi / Codex / Claude / OpenCode → 确定性验证最终状态 → 与旧版本比较 → PR Gate

ReplayLoom 关注的不是「Agent 的思考过程像不像」，而是**它最终有没有把世界改成正确的状态**。同一个用例可以用不同的 Agent、不同版本的 Harness 重放；只要最终工作区满足确定性检查，就算通过。

- 运行时零第三方依赖（Python 3.11+ 标准库）
- 用例自包含（`case.json` + `prompt.md` + 初始工作区快照）
- 默认干净沙箱：临时工作区 + 显式环境变量白名单 + 超时进程组清理
- 可直接作为 CI / PR Gate 使用：退出码 + JSON + Markdown 报告

---

## 核心流水线

```
真实失败 ──record──▶ Failure Bundle ──case new──▶ 回归用例（自包含）
                                                      │
                                                      ▼
                                              replay：干净沙箱
                                                      │
                                    ┌─────────────────┴─────────────────┐
                                    ▼                                   ▼
                              旧版本 baseline                    新版本 candidate
                                    └─────────────────┬─────────────────┘
                                                      ▼
                                          确定性验证最终状态（checks）
                                                      │
                                                      ▼
                                      比较（fixed / regression / …）→ PR Gate
```

| 阶段 | 做什么 | 代码 |
| --- | --- | --- |
| 捕获 `record` | 在真实工作区执行 Agent 命令，保存 prompt、初始/最终工作区快照、日志、git 信息、脱敏环境快照 | `capture.py` |
| 转用例 `case new` | 从 Bundle 生成自包含回归用例；显式声明检查，或从变更产物生成草稿检查 | `capture.py` |
| 重放 `replay` | 每个用例在全新临时目录中物化初始状态，清理环境变量，执行 Agent，快照最终状态 | `sandbox.py` / `runner.py` |
| 验证 `checks` | 只检查最终工作区和针对最终状态的命令，不依赖轨迹 | `verify.py` |
| 比较 & Gate `gate` | 同用例分别跑旧/新版本，比较通过状态与最终文件差异，输出 PR Gate 结论 | `gate.py` |
| Agent 适配 | Pi / Codex / Claude / OpenCode 的默认无头命令，可逐用例或逐次覆盖 | `agents.py` |

---

## 安装

Python 侧（Python >= 3.11，零第三方运行时依赖）：

```bash
pip install -e .
replayloom --version
```

Pi Agent 端基于 `@earendil-works/pi-coding-agent` SDK（需要 Node.js >= 22.19）：

```bash
npm install --ignore-scripts
```

未执行 `npm install` 时，runner 也会自动回退解析本机 Pi 安装器管理的 SDK
（`~/.pi/agent/install/releases/<version>/node_modules/@earendil-works/pi-coding-agent`）；
也可以用 `PI_CODING_AGENT_MODULE` 显式指向包入口或包目录。

也可以不安装 Python 包直接运行：

```bash
PYTHONPATH=src python3 -m replayloom --help
```

---

## 5 分钟演示

仓库自带一个纯本地 mock 用例 `examples/hello-fix`（不调用真实模型）：

```bash
# 1. 校验用例
replayloom case validate examples/hello-fix

# 2. 重放并确定性验证最终状态
replayloom replay examples/hello-fix

# 3. 旧版本失败、新版本通过 → fixed → Gate PASS
replayloom gate examples/hello-fix \
  --baseline '["python3","-c","pass","{prompt}"]'

# 4. 旧版本通过、新版本失败 → regression → Gate FAIL（退出码 1）
replayloom gate examples/hello-fix \
  --baseline '["python3","-c","from pathlib import Path; Path(\"hello.txt\").write_text(\"hello\")","{prompt}"]' \
  --candidate '["python3","-c","pass","{prompt}"]'
```

---

## 从真实失败到 PR Gate

### 1. 捕获真实失败

`record` 会真实执行 Agent 命令（适合无头模式），即使命令失败也会产出完整 Bundle：

```bash
# 不写 -- 后面的命令时使用适配器默认命令：
# replayloom-pi-agent --prompt-file "{prompt_file}"
replayloom record \
  --agent pi \
  --task-file prompts/bug-123.md \
  --workspace ./repo \
  -o bundles/bug-123
```

使用自定义命令（命令里必须出现 `{prompt}` 或 `{prompt_file}`；没有占位符时自动在末尾追加 `{prompt}`）：

```bash
# Pi SDK runner 支持模型、思考等级、工具白名单等参数
replayloom record \
  --agent pi \
  --task "修复 issue #123" \
  --workspace ./repo \
  -o bundles/bug-123 \
  -- replayloom-pi-agent \
       --model "anthropic/claude-sonnet-4-5:high" \
       --prompt-file "{prompt_file}"

# 其他 Agent CLI 仍可按原样接入
replayloom record \
  --agent claude \
  --task "修复 issue #123" \
  --workspace ./repo \
  -o bundles/bug-123 \
  -- claude -p "{prompt}" --dangerously-skip-permissions
```

Bundle 结构：

```
bundles/bug-123/
  manifest.json        # 退出码、耗时、git 信息、命令模板、初始/最终文件哈希与变更
  prompt.md            # 输入任务
  environment.json     # OS / Python / git / 命令模板 / 脱敏后的环境变量
  initial/             # 失败前的初始工作区快照（重放的起点）
  final/               # 失败后的最终工作区快照（失败产物，供分析）
  logs/stdout.log
  logs/stderr.log
  trajectory.jsonl     # Pi SDK 会话事件（JSONL，由 runner 写出）
```

说明：

- `manifest.json` 中保留 `{prompt}` 形式的 `command_template`，方便直接转成用例。
- 环境变量快照中名称匹配 `TOKEN/SECRET/PASSWORD/API_KEY/AUTH/...` 的值会写成 `<redacted>`，不落盘；
  但 **prompt 与 stdout/stderr 日志按原文保存**，捕获前请自行确认其中不含敏感信息。
- 捕获流程本身成功时 `record` 退出码为 0（即使被捕获的 Agent 失败）；被捕获的退出码记录在 manifest 中。

### 2. 转成回归用例

```bash
replayloom case new \
  --from-bundle bundles/bug-123 \
  -o cases/bug-123 \
  --title "issue #123: 修复导出逻辑" \
  --verify-command "pytest -q tests/test_export.py" \
  --expect-file src/exporter.py \
  --expect-contains "src/exporter.py=def export_csv" \
  --expect-sha256 "docs/out.md=<64位sha256>" \
  --agent-name pi
```

- `--verify-command` 生成 `command` 检查（退出码 0 为通过），可重复。
- `--expect-file` / `--expect-contains PATH=TEXT` / `--expect-sha256 PATH=HASH` 生成对应的最终状态检查。
- 如果一条检查都没给，会从 Bundle 中「新增/修改的产物」生成 `file_exists` **草稿检查**；草稿只能证明「文件存在」，请在提交前替换为真正的测试或内容断言。
- 生成的用例目录自包含：

```
cases/bug-123/
  case.json
  prompt.md
  workspace/           # 失败发生前的初始工作区（不含 .git 等默认排除项）
```

也可以手写 `case.json`：

```json
{
  "schema": 1,
  "id": "bug-123",
  "title": "issue #123: 修复导出逻辑",
  "task": {
    "prompt_file": "prompt.md",
    "timeout_sec": 600,
    "setup": []
  },
  "workspace": {
    "kind": "files",
    "dir": "workspace"
  },
  "agent": {
    "name": "pi",
    "command": ["replayloom-pi-agent", "--prompt-file", "{prompt_file}"],
    "env_mode": "clean"
  },
  "checks": [
    {"name": "pytest", "type": "command", "command": ["pytest", "-q", "tests/test_export.py"]},
    {"name": "impl", "type": "file_contains", "path": "src/exporter.py", "text": "def export_csv"}
  ]
}
```

`workspace.kind` 除了 `files` 还支持 `git`：

```json
{
  "workspace": {"kind": "git", "repo": "../my-repo", "base": "abc1234"},
  "task": {"prompt": "...", "setup": ["pip install -e ."]}
}
```

重放时会在临时目录 `git clone --no-hardlinks` 后 `checkout --detach <base>`，不会污染源仓库（未提交改动、当前分支状态都不会带进去）。

### 3. 在干净环境重放

```bash
replayloom replay cases/bug-123
# 指定 Agent 覆盖用例里的配置
replayloom replay cases/bug-123 --agent claude --json
```

一次重放会：

1. 在 `.replayloom/runs/.work/` 下创建临时沙箱与全新工作区（`files` 复制初始快照 / `git` 重新克隆基线提交）；
2. 执行 `task.setup`（例如安装依赖）；
3. 构造干净环境变量，执行 Agent 命令（独立进程组，超时整组 kill）；
4. 将最终工作区快照保存到运行目录的 `final_workspace/`，并计算文件哈希清单；
5. 在工作区上执行所有 `checks`（只检查最终状态）；
6. 写出 `report.json`，删除临时沙箱（`--keep-sandbox` 可保留）。

运行产物：

```
.replayloom/runs/<时间>-<case>-<label>-<随机>/
  report.json
  stdout.log
  stderr.log
  trajectory.jsonl    # Pi SDK 结构化会话事件（session 头 + agent/tool/message 事件）
  final_workspace/
```

#### 干净环境规则

- **工作区**：每次从用例初始状态重新物化；上一次运行的产物不会泄漏到下一次。
- **环境变量（默认 `env_mode: "clean"`）**：只继承基础运行变量（`PATH/HOME/LANG/TZ/TERM/TMPDIR/...`）和模型提供方/Agent 的认证配置
  （`ANTHROPIC_*`、`OPENAI_*`、`CLAUDE_*`、`CODEX_*`、`OPENCODE_*`、`PI_*` 等常见 key），
  加上 `agent.env`、`--env`、`agent.inherit_env`、`--inherit-env` 显式声明的变量；其他父进程变量不会传入。
- 需要完全继承父环境时设置 `agent.env_mode: "inherit"`。
- 环境变量值不会写进报告，只记录变量名；`record` 的环境快照会脱敏。
- **注意**：当前隔离边界是「文件系统工作区 + 环境变量白名单 + 进程组超时」，**不是操作系统/网络级沙箱**。
  高风险仓库或不可信 Agent 请放在容器/VM 中运行（容器后端在路线图中）。

### 4. 确定性验证最终状态

`checks` 全部基于最终工作区，不读取轨迹；任何 Agent 只要达成相同的最终状态就通过。所有检查默认必填，`"required": false` 可设为仅报告不阻断。

| 类型 | 字段 | 含义 |
| --- | --- | --- |
| `file_exists` | `path` | 文件存在 |
| `file_absent` | `path` | 路径不存在 |
| `file_contains` | `path`, `text` | 文件包含子串 |
| `file_not_contains` | `path`, `text` | 文件不包含子串 |
| `file_matches` | `path`, `pattern` | 文件匹配正则（多行模式） |
| `file_sha256` | `path`, `sha256` | 文件 sha256 精确匹配 |
| `file_equals` | `path`, `content` | 文件全文精确相等 |
| `json_equals` | `path`, `pointer`, `equals` | JSON 点路径/索引取值相等，如 `a.b[2].c`、`a.0` |
| `command` | `command`, `expect_exit`(默认 0), 可选 `cwd`/`env`/`timeout_sec`/`stdout_contains`/`stdout_matches`/`stderr_contains` | 在工作区执行命令并检查退出码/输出 |

路径检查只允许工作区内的相对路径（拒绝绝对路径和 `..` 逃逸）。`command` 使用 argv 列表或 shell-like 字符串（`shlex` 解析，不经过 shell）；需要 shell 特性请显式写 `["sh", "-c", "..."]`。

### 5. 与旧版本比较并做 PR Gate

```bash
replayloom gate cases/bug-123 cases/bug-124 \
  --baseline '["/opt/old/pi","-p","{prompt}"]' \
  --candidate '["/opt/new/pi","-p","{prompt}"]' \
  --report-json reports/gate.json \
  --report-md reports/gate.md
```

- `--baseline`：旧版本命令（适配器名 / JSON 数组 / shell-like 字符串）；省略则不比较，只要求 candidate 通过。
- `--candidate`：新版本命令；省略则使用每个用例自身 `agent.command`。
- 命令模板支持占位符 `{prompt}`、`{prompt_file}`、`{sandbox}`。
- 每个用例分别生成 baseline 和 candidate 两次独立干净重放。

Gate 判定：

| baseline | candidate | 比较结论 | Gate |
| --- | --- | --- | --- |
| pass | pass | `stable-pass` | PASS |
| fail | pass | `fixed` | PASS |
| pass | fail | `regression` | **FAIL** |
| fail | fail | `stable-fail` | **FAIL**（`--allow-still-failing` 时 PASS） |
| 未提供 | pass | `no-baseline` | PASS |
| 未提供 | fail | `no-baseline` | **FAIL** |

退出码：`0` Gate 通过；`1` Gate 失败（含回归或 candidate 失败）；`2` 用法/配置错误。报告还会给出 baseline 与 candidate 最终状态文件清单的 `added` / `removed` / `changed` 差异，以及各自运行产物目录。

---

## Agent 端

### Pi：基于 `@earendil-works/pi-coding-agent` SDK

`pi` 适配器的 agent 端不是简单的 CLI 模板，而是一个 Node runner
（`src/replayloom/agent/pi_runner.mjs`），直接调用
`@earendil-works/pi-coding-agent` 的 SDK：

- 每个用例创建一个 **in-memory `SessionManager`**，不会读写用户持久化会话；
- 以沙箱工作区为 `cwd` 运行一次 `session.prompt()`；
- 订阅 `AgentSessionEvent`，把 session 头、`agent_start`、`message_end`、
  `tool_execution_*`、`agent_settled` 等事件写入 JSONL 轨迹
  （`REPLAYLOOM_TRAJECTORY` 或 `--events`）；
- 最终 assistant 文本写到 stdout，诊断写到 stderr；
- 当 assistant 的 `stopReason` 不是 `stop`（`error` / `aborted` / `length` 等）时
  以非零退出码结束，让 ReplayLoom 正确判定 Agent 失败；
- Python 侧通过 `replayloom-pi-agent`（`pi_bridge.py`）启动 Node runner，
  POSIX 上使用 `execv` 交接进程，超时按进程组直接终止 Node。

可用参数（写在 `case.agent.command` 或 `--agent` 命令模板中）：

```bash
replayloom-pi-agent \
  --prompt-file "{prompt_file}" \
  [--model provider/model[:thinking] | --model fuzzy-name] \
  [--provider <id>] \
  [--thinking off|minimal|low|medium|high|xhigh|max] \
  [--tools read,bash,edit,write] \
  [--exclude-tools <list>] \
  [--no-tools] \
  [--agent-dir <pi config dir>] \
  [--events <trajectory.jsonl>]
```

示例：用 Pi SDK 指定模型重放

```bash
replayloom replay cases/bug-123 \
  --agent '["replayloom-pi-agent","--model","anthropic/claude-sonnet-4-5:high","--prompt-file","{prompt_file}"]'
```

默认模型、认证与资源配置沿用 Pi 的 settings / auth（`~/.pi/agent`，或
`--agent-dir` / `PI_CODING_AGENT_DIR`）。

### 其他适配器

| 适配器 | 默认命令 |
| --- | --- |
| `pi` | `replayloom-pi-agent --prompt-file "{prompt_file}"`（`@earendil-works/pi-coding-agent` SDK） |
| `codex` | `codex exec --full-auto "{prompt}"` |
| `claude` | `claude -p "{prompt}" --dangerously-skip-permissions` |
| `opencode` | `opencode run "{prompt}"` |

查看内置适配器：`replayloom agents`。

覆盖方式示例：

```bash
replayloom replay cases/bug-123 --agent '["claude","-p","{prompt}","--model","sonnet"]'
replayloom replay cases/bug-123 --agent 'codex exec --full-auto "{prompt}"'
```

每条 Agent 命令都以工作区为 cwd、无 stdin 运行；超时按进程组终止。
`trajectory.jsonl` 目前由 Pi SDK runner 产出，其他适配器可通过 `REPLAYLOOM_TRAJECTORY`
环境变量自行写入。

---

## 接入 GitHub Actions（PR Gate）

见 `examples/github-actions-pr-gate.yml`。核心是让 `replayloom gate` 的退出码直接决定 PR 检查结果，并把 Markdown/JSON 报告和运行产物上传为 artifact：

```yaml
- name: ReplayLoom PR Gate
  env:
    ANTHROPIC_API_KEY: ${{ secrets.ANTHROPIC_API_KEY }}
  run: |
    replayloom gate cases/*/case.json \
      --baseline '["replayloom-pi-agent","--prompt-file","{prompt_file}"]' \
      --candidate '["replayloom-pi-agent","--prompt-file","{prompt_file}"]' \
      --report-json reports/gate.json \
      --report-md reports/gate.md
```

> 注意：`gate` 的位置参数接受一个或多个用例路径（目录或 `case.json`），不做目录递归扫描；用 shell 通配或显式列出用例。

---

## 项目结构

```
src/replayloom/
  cli.py         # 命令行入口：agents / record / case new / case validate / replay / gate
  capture.py     # record 捕获 Bundle、case new 转回归用例
  case.py        # case.json 模型、加载与校验
  agents.py      # Pi/Codex/Claude/OpenCode 适配器与命令模板解析
  pi_bridge.py   # replayloom-pi-agent：定位 Node 并启动 Pi SDK runner
  agent/
    pi_runner.mjs # Agent 端：@earendil-works/pi-coding-agent SDK 会话与事件轨迹
  sandbox.py     # 干净工作区物化、环境变量白名单
  runner.py      # 单用例重放、超时控制、报告与产物
  verify.py      # 确定性最终状态检查
  gate.py        # 旧/新版本比较、Gate 判定、Markdown/JSON 报告
  util.py        # 哈希、快照、脱敏、路径安全等工具
package.json / package-lock.json  # Node 侧依赖：@earendil-works/pi-coding-agent 1.11.0
examples/
  hello-fix/                      # 可离线运行的 mock 用例
  github-actions-pr-gate.yml      # PR Gate workflow 示例
tests/                            # pytest 用例（无外部依赖）
```

### 设计约束

- **最终状态优先**：验证器不读取轨迹、不匹配自然语言回答，避免把 Agent 的措辞/路径差异误判为回归。
- **用例自包含、可复现**：初始工作区、prompt、检查规则都在用例目录内；git 用例固定基线提交。
- **旧新对比**：同一用例对 baseline / candidate 各跑一次，只在干净沙箱中比较。
- **Agent 端基于 Pi SDK**：默认 Pi 驱动直接 import `@earendil-works/pi-coding-agent`，使用
  in-memory 会话并把结构化事件写到运行目录；轨迹仅作观测，不参与通过判定。
- **默认安全落盘**：环境快照脱敏；报告中只记录环境变量名。prompt/logs/产物按原样保存，由使用者负责脱敏。
- **零运行时依赖**：仅使用 Python 标准库，方便放进任意 CI 镜像。

---

## 当前边界与路线图

已实现（v0.1）：

- `record` 捕获真实失败（依赖无头命令；命名空间/容器隔离尚未实现）
- `case new` 转回归用例（显式检查 + 产物草稿检查）
- 干净工作区重放（`files` 快照与 `git` 克隆）；环境变量白名单；超时进程组清理
- 9 类确定性最终状态检查
- `baseline` vs `candidate` 比较、PR Gate 退出码与 JSON/Markdown 报告
- Pi agent 端基于 `@earendil-works/pi-coding-agent` SDK（in-memory 会话、结构化 JSONL 轨迹）
- Codex / Claude / OpenCode 默认命令模板

后续方向：

- 从「已经发生的失败」导入现有日志/产物，生成 Bundle（`import` 子命令）
- Docker / 容器隔离后端，支持依赖与网络配额
- 套件配置与用例目录扫描（`replayloom.yml`）、并发重放
- 基于已记录的 Pi 轨迹做 token/费用汇总与对比（仅观测，不参与最终状态判定）
- PR 评论与 SARIF/Annotations 输出

---

## 开发与测试

```bash
python3 -m pytest -q
```

测试覆盖：命令模板与适配器、Pi SDK runner（使用 fake SDK 校验事件轨迹/模型解析/错误退出码）与 `replayloom-pi-agent` 启动器、全部检查类型与错误详情、干净环境隔离、工作区隔离、超时、git 工作区、捕获与脱敏、Bundle→用例转换、baseline/candidate 比较与 Gate 退出码/报告。
