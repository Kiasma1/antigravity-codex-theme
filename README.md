# antigravity-codex-theme

Google Antigravity（`2.30.x` – `2.37+`）桌面端增强插件，通过本地 CDP 实时注入，不修改安装包，支持 macOS / Windows / Linux（需 **Node.js >= 22.13.0**）。

![Codex 浅色与深色模式对比](assets/light-dark-themes.png)

## 本 Fork 改动

基于上游 [nkjDSLcvanv/antigravity-codex-theme](https://github.com/nkjDSLcvanv/antigravity-codex-theme)（`v1.5.0`）维护，重点做了安全加固、稳定性修复与个人增强：

- **安全与更新加固**：严格校验 `localhost` Origin 防前缀域名绕过；自更新对 `install.mjs` 做 SHA-256 校验、原子切换 `core/` 并在失败时自动回滚；拒绝覆写语法损坏的 `user/config.json`；禁止 Windows `tasklist` 盲杀无关 `node.exe`。
- **稳定性与无障碍**：修补子进程 `stdin` `EPIPE`、CDP 超时/竞态、Windows 桌面递归扫描 `.lnk` 超时、`enabled: false` 残留复活与配额离线重试风暴；补齐设置保存失败回滚、窄屏/缩放防溢出、WCAG AA 对比度、键盘可达性与 `prefers-reduced-motion`，补充 196 项 `node:test` 单元与回归测试。
- **内置 `user/` 实用扩展**（在 **设置 → Codex 主题** 或 `user/config.json` 中可随时开关 `customCss` / `customJs`）：
  - **配额清晰化**（[user/custom.css](user/custom.css)）：所有额度百分比加上 `剩` 前缀并改用绿/黄/红电量语义，消除 `0%` / `100%` 误读。
  - **全量提问目录**（[user/custom.js](user/custom.js)）：右侧 300px 悬停大纲，通过宿主原生接口加载全量历史轮次（不再受「加载更早消息」分页限制），支持点击与 `Alt+↑/↓` 跨分页直跳高亮、悬停查看 1 行 AI 回复摘要，并自动避让 Monaco 编辑器与终端。
  - **会话模式胶囊 `Ponytail` / `ADHD`**（[user/custom.js](user/custom.js)、[user/session-modes-daemon.mjs](user/session-modes-daemon.mjs)）：适配 Antigravity 行为插件 [Ponytail](https://github.com/DietrichGebert/ponytail)（极简最小改动模式，绿灯后缀 `·U` / `·L` 对应 `ultra` / `lite`）与 [I Have ADHD](https://github.com/ayghri/i-have-adhd)（ADHD 友好行动导向输出）。常驻侧栏设置行右侧，点击可循环填入切换指令（`/ponytail full → ultra → lite → stop`、`/i-have-adhd ↔ stop adhd mode`，有未发草稿时拒绝覆盖）；运行 `node user/session-modes-daemon.mjs` 后实时读取当前会话 SQLite 与插件启用状态点亮绿/灰灯，未运行后台时仍可直接点击填指令。

## 核心功能

- **Codex 昼夜主题与字体**：纯白 / 炭灰双配色自动随外观切换；支持扫描本机字体并按全局或 UI / 对话 / 代码分区指定。
- **中文界面与原生菜单汉化**：内置 `2,100+` 词条，覆盖主界面、Swarm 看板与原生右键菜单，支持 [user/i18n.override.json](user/i18n.override.json) 覆写。
- **模型额度与本地用量分析**：侧栏与面板底部显示 `5h` / `7d` 剩余额度与重置时间（6×6 样式）；可选开启设置页本地用量与分析面板。
- **实时会话状态与统计**：输入框底部展示速度、上下文占比与缓存命中率，支持分屏多对话、每轮统计及可选只读 SSH Remote。
- **效率增强（按需开启）**：侧栏活动视图（`⌥⌘U` / `Ctrl+Alt+U`）与基于 `agy` 的输入框下一句预测（`Tab` / `→` 补全）。
- **嵌入式设置页**：在 **设置 → Codex 主题** 中可视化开关所有模块，实时同步至 `user/config.json` 并支持面板内热更新。

## 快速开始

```bash
git clone https://github.com/Kiasma1/antigravity-codex-theme.git
cd antigravity-codex-theme
node install.mjs install
node --disable-warning=ExperimentalWarning install.mjs doctor
```

> 若 Antigravity 此前未带 `--remote-debugging-port=0` 启动，重启一次应用或运行 `node install.mjs relaunch` 即可生效。

## 常用命令

| 命令 | 说明 |
| :--- | :--- |
| `node install.mjs install --only i18n,metrics` | 按需安装（可选：`theme`、`i18n`、`metrics`、`fixes`、`suggest`、`activity`、`analytics`） |
| `node install.mjs update [--check]` | 检查并应用本 Fork 更新（自动备份 `core.prev/`，保留 `user/`） |
| `node install.mjs rollback` / `uninstall` | 回滚上一版本 / 卸载服务并还原原生样式与英文界面 |
| `node install.mjs build-manifest && npm run check && npm test` | 修改 `core/` 后重建校验清单并运行全部检查与单测 |

更多操作细节（含精简拉取与排障）见 [SKILL.md](SKILL.md)。

## 上游与协议

- 上游仓库：`https://github.com/nkjDSLcvanv/antigravity-codex-theme.git`
- 早期调研参考：[Anarcadia/chuanban-antigravity-theme-patch](https://github.com/Anarcadia/chuanban-antigravity-theme-patch)
- 开源协议：[MIT License](LICENSE)
