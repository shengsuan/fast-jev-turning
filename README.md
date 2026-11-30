# fast-jev-turning

Claude Code Hook 插件：当 Agent 新收到的请求与当前会话无关时，提醒用户开启新会话，避免携带无关的历史上下文浪费 token 并干扰判断。

## 功能

通过 TypeSafe Jev 服务判断新请求与当前对话历史的相关性。当判定新请求与当前会话“无关”的概率超过阈值时，拦截该请求并提示用户回复数字：

1. 回复 `1`：在当前 tmux pane 中自动执行 `/clear` 开启新会话，并自动发送刚才的请求（推荐）；
2. 回复 `2`：继续使用当前会话，自动发送刚才的请求。

自动切换依赖 tmux：插件通过 `tmux send-keys` / `paste-buffer` 操作当前 pane。若不在 tmux 中运行，则退回手动提示（输入 `/clear` 或原样重发）。

支持 `SessionStart`、`Stop`、`UserPromptSubmit` 三个 Claude Code Hook 事件，维护每个会话的空闲/忙状态与去重记录，避免重复判断。

## 项目结构

```
fast-jev-turning/
├── src/
│   └── turning.ts          # Hook 主逻辑（TS）
├── dist/
│   └── turning.js          # 构建输出（由 tsc 生成）
├── .claude-plugin/
│   ├── plugin.json         # 插件元数据与用户配置项
│   └── marketplace.json    # 插件市场信息
├── settings.json           # Claude Code Hooks 注册配置
├── package.json
├── tsconfig.json
└── README.md
```

## 快速开始

### 1. 安装依赖并构建

```bash
npm install
npm run build
```

构建后会在 `dist/turning.js` 生成可执行的 JS 文件。

### 2. 注册 Hook

将 `settings.json` 中的 Hook 配置合并到你的 Claude Code 配置（通常位于 `~/.claude/settings.json`）：

```json
{
  "hooks": {
    "SessionStart": [
      {
        "hooks": [
          {
            "type": "command",
            "command": "node \"$HOME/.claude/plugins/fast-jev-turning/dist/turning.js\"",
            "timeout": 5
          }
        ]
      }
    ],
    "Stop": [
      {
        "hooks": [
          {
            "type": "command",
          "command": "node \"$HOME/.claude/plugins/fast-jev-turning/dist/turning.js\"",
          "timeout": 5
        }
      ]
    ],
    "UserPromptSubmit": [
      {
        "hooks": [
          {
            "type": "command",
            "command": "node \"$HOME/.claude/plugins/fast-jev-turning/dist/turning.js\"",
            "timeout": 30
          }
        ]
      }
    ]
  }
}
```

确保 `dist/turning.js` 已构建并放在 `$HOME/.claude/plugins/fast-jev-turning/dist/`（或修改 `command` 中的路径）。

### 3. 配置环境变量

在 `~/.bashrc`、`~/.zshrc` 或 `settings.json` 的 `env` 字段中设置：

| 环境变量 | 说明 | 默认值 | 必填 |
|---|---|---|---|
| `FAST_JEV_TURNING_ENABLE` | 是否启用插件；设为 `false` 将完全禁用，所有请求正常通过 | `true` | 否 |
| `TYPESAFE_API_KEY` | TypeSafe API Key，用于调用 Jev 判定接口 | — | 是（或在 plugin.json 的 `userConfig.apiKey` 中设置） |
| `TYPESAFE_BASE_URL` | 判定服务端点 | `https://api.typesafe.ai/v1/systemone` | 否 |
| `TYPESAFE_MODEL` | Jev 模型名称 | `jev-latest` | 否 |
| `SESSION_GUARD_TIMEOUT_MS` | 判定请求超时（毫秒） | `20000` | 否 |
| `SESSION_GUARD_MIN_CONTEXT_BYTES` | 转录文件小于此字节数时不做判定 | `20000` | 否 |
| `SESSION_GUARD_MIN_UNRELATED_PROB` | 判定为无关的概率阈值，高于此值即提醒 | `0.7` | 否 |
| `SESSION_GUARD_STATE_DIR` | 会话状态文件目录 | `~/.claude/session-guard` | 否 |
| `SESSION_GUARD_DEBUG` | 设为 `1` 开启调试日志（输出到 stderr） | — | 否 |

`settings.json` 中已预留 `env` 字段示例：

```json
{
  "env": {
    "TYPESAFE_API_KEY": "your-typesafe-api-key",
    "TYPESAFE_MODEL": "jev-latest"
  }
}
```

## Claude Code 插件安装说明

以下步骤将 `fast-jev-turning` 作为完整的 Claude Code Hook 插件安装到你的本地环境：

```sh
claude plugin marketplace add shengsuan/fast-jev-turning
claude plugin install fast-jev-turning@fast-jev-turning
```

## 插件配置（`.claude-plugin/plugin.json`）

`userConfig` 中可供前端/市场界面读取的配置项：

- `enabled`（布尔）：是否启用插件，设为 `false` 将完全禁用，所有请求正常通过；默认 `true`
- `apiKey`（敏感）：TypeSafe API Key
- `baseUrl`：判定服务端点
- `model`：Jev 模型，默认 `jev-latest`
- `minUnrelated`：无关判定阈值，默认 `0.7`
- `minContextBytes`：最小上下文字节数，默认 `20000`
- `timeoutMs`：判定请求超时，默认 `20000`

## 开发

```bash
# 安装依赖
npm install

# 编译 TypeScript
npm run build

# 类型检查（tsc --noEmit）
npx tsc --noEmit
```

`tsconfig.json` 采用 `NodeNext` 模块，输出目录为 `dist/`，入口为 `src/turning.ts`。

## 注意事项

- 插件依赖 `fetch`（Node 18+ 原生支持），如运行在较旧的 Node 版本需自行 polyfill。
- 判定请求会把最近几轮对话（head + tail）发送到 TypeSafe Jev 接口，请确保 `TYPESAFE_API_KEY` 保密，不要提交到版本库。
- 若 `TYPESAFE_API_KEY` 未配置，插件会跳过判断并静默放行，不会拦截用户请求。
- `marketplace.json` 中的 `owner` 字段为空，发布到插件市场前请填写实际的作者名称与链接。

## 许可证

MIT