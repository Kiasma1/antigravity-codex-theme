# antigravity-codex-theme

Google Antigravity（`2.30.x` – `2.37+`）桌面端增强插件：通过本地 CDP 实时注入，不修改安装包，提供 Codex 昼夜主题、中文界面与原生右键菜单汉化、模型额度、实时会话统计及多项日常效率增强（支持 macOS / Windows / Linux，需 **Node.js >= 22.13.0**）。

![Codex 浅色与深色模式对比（含本地文件右键直达、全量提问目录与模式胶囊）](assets/light-dark-themes.png)

## 本 Fork 特色与增强

基于上游 [nkjDSLcvanv/antigravity-codex-theme](https://github.com/nkjDSLcvanv/antigravity-codex-theme)（`v1.5.0`）持续维护，重点加入了安全加固、稳定性修复与 4 项默认内置的 `user/` 效率扩展（可在 **设置 → Codex 主题** 或 `user/config.json` 中随时开关 `customCss` / `customJs`）：

| 扩展能力 | 适用平台 | 说明 |
| :--- | :--- | :--- |
| **本地文件右键直达 & `Alt+左键`** | **仅 Windows** | 在对话中的本地文件标签上保留左键应用内看源码；右键 `.html`/`.htm`/`.xhtml`/`.svg`/`.pdf`/`.mhtml` 在「复制」下新增 **「在外部浏览器打开」**（直接唤起系统默认 `https` 浏览器，严格校验本地存在性、`realpath` 后缀白名单与拒绝 UNC）与 **「在资源管理器中打开」**；右键其他本地文件新增 **「在资源管理器中打开」**（调用宿主原生 `revealInFilePicker` 高亮选中）。支持 `Alt+左键` 直达，不接管普通 `http(s)` 网页链接（实现见 [user/custom.js](user/custom.js)、[core/daemon/cdp-bridge.mjs](core/daemon/cdp-bridge.mjs)）。 |
| **全量提问目录** | 全平台 | 右侧 300px 悬停大纲，通过宿主原生接口加载全量历史轮次（突破「加载更早消息」分页限制），支持点击与 `Alt+↑/↓` 跨分页直跳高亮、悬停预览 1 行 AI 回复摘要，并自动避让 Monaco 编辑器与终端（[user/custom.js](user/custom.js)）。 |
| **会话模式胶囊 `Ponytail` / `ADHD`** | 全平台 | 适配行为插件 [Ponytail](https://github.com/DietrichGebert/ponytail)（绿标后缀 `·U` / `·L` 对应 `ultra` / `lite`）与 [I Have ADHD](https://github.com/ayghri/i-have-adhd)。常驻侧栏设置行右侧，已内置于主后台（[core/daemon/session-modes.mjs](core/daemon/session-modes.mjs)）随 `install` 自动运行：自动解析 `<user_rules>`、历史指令与插件状态，点击可循环填入切换指令（`/ponytail full → ultra → lite → stop`、`/i-have-adhd ↔ stop adhd mode`，输入框有未发草稿时拒绝覆盖）。 |
| **配额剩余语义化** | 全平台 | 侧栏与统计面板底部所有额度百分比统一加上 `剩` 前缀并改用绿/黄/红电量语义，消除 `0%` / `100%` 误读（[user/custom.css](user/custom.css)）。 |

### 安全与稳定性加固

- **安全与更新校验**：严格校验 `localhost` Origin 防止前缀域名绕过；自更新校验 `install.mjs` SHA-256、原子切换 `core/` 并在失败时自动回滚；拒绝覆写语法损坏的 `user/config.json`；禁止 Windows `tasklist` 误杀无关 `node.exe`。
- **稳定性与无障碍**：修复子进程 `stdin` `EPIPE`、CDP 超时/竞态、Windows 桌面递归扫描 `.lnk` 超时、`enabled: false` 残留复活、Antigravity `2.37+` 侧栏水平设置行配额挂载与配额离线重试风暴；补齐设置保存失败回滚、窄屏防溢出、WCAG AA 对比度、键盘可达性与 `prefers-reduced-motion`，覆盖 197 项 `node:test` 单元与回归测试。

## 核心基础功能

- **Codex 昼夜主题与自定义字体**：纯白（`codex-pure-white`）/ 炭灰（`codex-dark`）自动跟随系统切换；纯本地扫描本机字体，支持全局或 UI / 对话 / 代码三区独立配置。
- **中文界面与原生菜单汉化**：内置 `2,100+` 词条，覆盖主界面、Swarm 看板与 Electron 原生右键菜单，支持 [user/i18n.override.json](user/i18n.override.json) 覆写。
- **模型额度与用量分析**：侧栏与面板底部独立开关 `5h` / `7d` 剩余额度与重置时间（6×6 样式组合）；可选开启设置页本地用量分析面板。
- **实时会话状态与统计**：输入框底部实时展示速度、上下文占比与缓存命中率，支持分屏多对话、每轮统计及可选只读 SSH Remote。
- **按需效率模块**：侧栏活动视图（`⌥⌘U` / `Ctrl+Alt+U`）与基于 `agy` 的输入框下一句预测（`Tab` / `→` 补全）。
- **嵌入式设置页**：在 **设置 → Codex 主题** 中可视化管理全部模块并实时热重载 `user/config.json`，支持面板内一键检查更新。

## 快速开始

```bash
git clone https://github.com/Kiasma1/antigravity-codex-theme.git
cd antigravity-codex-theme
node install.mjs install
node --disable-warning=ExperimentalWarning install.mjs doctor
```

> 若 Antigravity 此前未带 `--remote-debugging-port=0` 启动，重启一次应用或运行 `node install.mjs relaunch` 即可生效。在 Windows 上若通过 Antigravity 内置隐藏终端代装且未开启外部浏览器，手动双击一次 `~/.gemini/antigravity/codex-theme/AntigravityCodexThemeDaemon.vbs` 即可让后台守护进程切回可见桌面。

## 常用命令

| 命令 | 说明 |
| :--- | :--- |
| `node install.mjs install --only i18n,metrics` | 按需安装（可选：`theme`、`i18n`、`metrics`、`fixes`、`suggest`、`activity`、`analytics`） |
| `node install.mjs update [--check]` | 检查并应用本 Fork 更新（自动备份 `core.prev/`，保留 `user/`） |
| `node install.mjs rollback` / `uninstall` | 回滚上一版本 / 卸载服务并还原原生样式与英文界面 |
| `node install.mjs build-manifest && npm run check && npm test` | 修改 `core/` 后重建校验清单并运行全部语法检查与单测 |

更多操作细节（含精简拉取与排障）见 [SKILL.md](SKILL.md)。

## 上游与协议

- 上游仓库：`https://github.com/nkjDSLcvanv/antigravity-codex-theme.git`
- 早期调研参考：[Anarcadia/chuanban-antigravity-theme-patch](https://github.com/Anarcadia/chuanban-antigravity-theme-patch)
- 开源协议：[MIT License](LICENSE)
