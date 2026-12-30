# Changelog / Release List

本项目遵循语义化版本规范（[Semantic Versioning](https://semver.org/)），记录所有正式版本的变更内容。

---

## [v1.4.5] - 2026-12-31

### 视觉与主题融合 (UI & Theming)
- **全面对齐 Antigravity 原生深浅色主题，实现无缝一体化视觉** (`sidecars/panel/styles.css`, `sidecars/panel/index.html`, `sidecars/panel/app.js`)：
  - 将「自动中文会话标题」管理界面从带黑框遮罩的弹窗改为直接铺满侧边栏的原生二级视图（左上角「返回」切回文档预览，内容区按 760px 居中可读列铺展，与 Antigravity 原生界面浑然一体且零额外遮罩开销）；
  - 全面对接 Antigravity 宿主注入的原生 CSS Token（`--background`、`--card`、`--card-border`、`--border`、`--secondary`、`--muted`、`--foreground`、`--muted-foreground`、`--primary`、`--primary-foreground`、`--error`、`--font-family`）及原生细滚动条样式；
  - 新增宿主 `theme-change` 亮度感知并自动同步 `data-theme` 与 `color-scheme`（浅色/深色自动切换 `<select>` 菜单、滚动条、Toast、按钮文字与语义状态色，消除浅色/深色模式下的硬编码色差）。

---

## [v1.4.4] - 2026-12-31

### 性能优化 (Performance)
- **根治侧边栏与管理浮层低帧率卡顿** (`sidecars/panel/styles.css`, `sidecars/panel/app.js`)：
  - 移除全屏遮罩（`.zh-modal-backdrop`）的 `backdrop-filter: blur(6px)` 与 PDF 页码徽标的 `backdrop-filter: blur(4px)`，消除 Electron 嵌套 iframe 合成器每帧全屏高斯模糊重算的性能瓶颈；
  - 为弹窗、滚动列表、每条记录卡片及旋转加载环补充 `contain` 绘制隔离与独立 GPU 合成层（`transform: translateZ(0)` / `will-change`），大幅收窄滚轮与动画重绘区域；
  - 将文档视口的非 passive `wheel` 缩放监听改为仅在按下 `Ctrl`/`Cmd` 时动态挂载，恢复日常文档滚动的 Chromium 合成器线程满帧滚动。

---

## [v1.4.3] - 2026-12-31

### 优化与体验打磨 (UI & UX)
- **管理浮层大幅放大与护眼排版** (`sidecars/panel/styles.css`, `sidecars/panel/index.html`)：
  - 将弹窗尺寸从 `440px` 窄卡片扩展为自适应大浮层（`min(95vw, 720px)` × `min(90vh, 800px)`），取消列表区 `210px` 固定限高，改用弹性满高布局并全面放大字号、卡片留白与按钮点击热区；
  - 展示记录上限从 30 条放宽至 100 条。
- **按对话创建时间稳定排序与原地无跳动润色** (`sidecars/panel/zh-title.mjs`, `sidecars/panel/main.mjs`, `sidecars/panel/app.js`)：
  - 历史记录与扫描列表统一按对话原始创建时间（`metadata.createTime`）降序排列，并自动一次性回填旧记录的创建时间；
  - 点击「模型润色」后按钮前置旋转加载圆环，完成后原地更新标题、按钮短显绿色「✓ 润色完成」且卡片淡绿高光提示，不移动该条位置、不重置滚动条。

---

## [v1.4.2] - 2026-12-31

### 新增与优化 (Added & Changed)
- **新增 `agy` CLI 常驻流式无头引擎（零弹窗、免每次冷启动、复用提示词缓存）** (`sidecars/panel/zh-title.mjs`, `sidecars/panel/index.html`, `sidecars/panel/app.js`, `sidecars/panel/styles.css`)：
  - 新增 `AgyStreamWorker` 常驻进程管理器，懒启动并复用 `agy --no-server --input-format stream-json --output-format stream-json` 子进程（自动探测 `PATH` 与官方默认安装路径，隔离空白工作目录，每 25 轮自动轮换、闲置 20 分钟自动休眠、Sidecar 退出同步回收）；
  - 彻底脱离桌面端 App 通知总线与会话侧边栏，实现 **0 系统弹窗、0 提示音、0 侧边栏残留**，并支持 12 条/次打包润色与未装 CLI 时自动降级免 Key 翻译；
  - 设置浮层「内置模型」新增运行方式切换（`agy CLI 常驻无头（0 弹窗）` / `桌面内置会话（免装 CLI）`）、本机 CLI 状态实时检测胶囊及轻模型选择（`gemini-4-hydrogen-low` / `gemini-helium-low` / `gemini-4-carbon-low`）。
- **单条标题「模型润色」一键直达** (`sidecars/panel/main.mjs`, `sidecars/panel/zh-title.mjs`, `sidecars/panel/app.js`, `sidecars/panel/styles.css`)：
  - 新增 `POST /api/zh-title/polish` 接口，直接基于保留的原英文标题与会话最新首句调用轻模型重新润色并覆盖写回，无需先还原再扫描重转；
  - 「最近自动转换记录」每条卡片右侧「还原」按钮正下方新增「模型润色」高亮小按钮，点一下即可完成单条重润色。

---

## [v1.4.1] - 2026-12-31

### 新增与优化 (Added & Changed)
- **原生调用 Antigravity 内置轻模型润色（免配外部 API Key，设为默认推荐引擎）** (`sidecars/panel/zh-title.mjs`, `sidecars/panel/index.html`, `sidecars/panel/styles.css`, `sidecars/panel/app.js`)：
  - 新增 `antigravity` 翻译引擎（可选 `flash_lite` 极速省额或 `flash`），直接复用本机已登录的 Antigravity 账号能力，结合英文原标题与用户首句 `state.summary` 生成地道精炼的简体中文标题；
  - 每次润色在 Sidecar 专属隔离项目中创建带 `qy-zh-title-worker` 标签的临时会话，后台完成后自动读取输出并立即调用 `DeleteConversation` 彻底删除，工作区与磁盘零残留，且三重防递归隔离；
  - 历史批量转换支持 12 条/次打包单次请求润色，显著提升批处理速度与语境一致性；若内置模型超时或异常，自动无缝降级至免 Key 双源翻译；
  - 侧边栏设置浮层升级为三档引擎切换：**内置模型（默认） / 免 Key 直译 / 自定义 API**。

---

## [v1.4.0] - 2026-12-31

### 新增 (Added)
- **自动中文会话标题服务（零主模型消耗、事件驱动原生 Sidecar 集成）** (`sidecars/panel/zh-title.mjs`, `sidecars/panel/main.mjs`)：
  - 基于 `fs.watch` 监听 Antigravity 本地 `annotations/*.pbtxt` 标注文件变更（带 1.2s 防抖、本地 `.pbtxt` 预检去重、顶层主会话过滤与启动 15 分钟窗口补扫），自动发现纯英文会话标题并直连本地 `ConversationService/UpdateConversation`（`node:http` 回环直连，规避系统代理干扰）写回精炼中文标题，全程零聊天尾巴、零主模型额度消耗、无项目沙箱弹窗；
  - 内置双源免 Key 翻译引擎（Google Translate GTX 优先，自动降级 MyMemory）与专有名词占位保护（保留 `Antigravity`、`Codex`、`Sidecar`、`MCP`、`BIOS`、`WPS` 等品牌与技术词原文，支持自定义扩展），开箱即用；
  - 可选轻模型语境润色（支持 OpenAI 兼容协议与 Google Gemini 协议，结合用户首句 `state.summary` 起标题，超时或失败自动无缝降级至免 Key 翻译），配置与历史状态持久化至 Sidecar 独立数据目录，不写入插件源码目录；
  - 新增 `/api/zh-title/status`、`/api/zh-title/config`、`/api/zh-title/test`、`/api/zh-title/scan`、`/api/zh-title/batch` 与 `/api/zh-title/revert` 六组管理接口，支持一键撤销还原原英文标题并自动记忆跳过，绝不覆盖用户手动重命名。
- **侧边栏顶栏极简设置入口与管理抽屉** (`sidecars/panel/index.html`, `sidecars/panel/styles.css`, `sidecars/panel/app.js`)：
  - 顶栏右侧新增带运行状态指示点的「自动中文会话标题」图标按钮，点击打开主题自适应管理浮层，支持一键开关、免 Key / 轻模型引擎切换与预设填充、实时测试翻译、历史英文会话扫描与勾选批量转中文，以及最近转换记录查看与单条还原。

---

## [v1.3.0] - 2026-12-03

### 新增与修复 (Added & Fixed)
- **伪装 `.docx` 魔数探测与 LibreOffice 无头 PDF 兜底转换** (`sidecars/panel/lib.mjs`, `sidecars/panel/main.mjs`, `sidecars/panel/app.js`)：
  - 新增 `inspectOfficeBuffer`、`isConvertibleDocxFallbackKind` 与 `findLibreOfficeExe`，基于文件头魔数、ZIP EOCD 与 OLE2 流特征精准区分标准 OOXML、PDF、加密 OLE2、伪装成 `.docx` 的旧版 `.doc` / RTF / HTML / MHTML / Word XML 及损坏文件；
  - Sidecar 后端新增 `GET /api/file/docx-fallback-pdf` 接口与并发去重转换缓存，自动调用本机 LibreOffice 将兼容伪 `.docx` 转为高清 PDF 渲染（30 秒超时保护）；实际为 PDF 的文件无缝切换至 PDF.js 渲染；加密、损坏或无可用转换器时输出清晰中文提示并引导顶部「Word 打开」，彻底消除英文 `Can't find end of central directory` 报错弹窗；
  - 修复 `ResizeObserver` 在 `.docx` 降级为 PDF 视图时未按当前实际视口调用 `fitCurrentToWidth()` 自适应宽度的细节问题。
- **宿主内嵌 `iframe` 复用与参数控制协议** (`sidecars/panel/app.js`)：
  - 新增 `qy-viewer:ready` / `qy-viewer:load` / `qy-viewer:clear` / `qy-viewer:ping` 跨窗口 `postMessage` 协议及 `watch=0`、`spreadsheet=client` URL/消息参数，支持宿主窗口复用常驻实例秒级切换文档。

### 优化与性能 (Performance & Changed)
- **Excel 大表边界裁剪、按需展开与服务端缓存** (`sidecars/panel/lib.mjs`, `sidecars/panel/main.mjs`, `sidecars/panel/app.js`, `sidecars/panel/styles.css`)：
  - 新增 `trimWorksheetRange` 与 `renderWorksheetToHtml` 过滤空白格式化幽灵行列，默认首屏按单个 Sheet 渲染前 2,000 行并提供底栏「展开全部行」按钮按需加载；服务端新增 3 份工作簿 LRU 缓存与闲时预热；统一普通单元格 `pre-wrap` 自动换行与横向表头吸顶适配。
- **PDF 多页尺寸异步分批校准** (`sidecars/panel/app.js`)：
  - 新增 `resolveRemainingPdfPageSizes`，首屏立即渲染后在后台分批校准其余页尺寸以兼顾首屏响应与异形页排版准确。

---

## [v1.2.2] - 2026-11-23

### 新增与优化 (Added & Fixed)
- **补齐 macOS 与 Linux 系统原生联动与防挂起加固**：
  - **macOS**：`pbcopy` 显式注入 UTF-8 Locale 环境变量（`buildMacUtf8Env`），修复 GUI 子进程环境下复制中文路径乱码的问题；`/api/action/reveal` 通过 `open -R` 在访达（Finder）中高亮定位并返回专属提示文案。
  - **Linux**：`/api/action/reveal` 新增三级定位链路——优先通过 Freedesktop D-Bus `org.freedesktop.FileManager1.ShowItems`（`gdbus` → `dbus-send`）在默认文件管理器中高亮选中目标文件，不支持时自动回退 `xdg-open` 打开父目录；`/api/action/copy-clipboard` 按 Wayland/X11 会话自适应切换 `wl-copy` / `xclip` / `xsel`，并使用 `stdio: ['pipe', 'ignore', 'ignore']` + `stdin` 错误监听杜绝剪贴板守护进程持锁挂死与 `EPIPE` 异常。
- **前端跨平台细节适配**：
  - `app.js` 按客户端系统动态区分「资源管理器 / 访达（Finder） / 文件管理器」提示文案，且 `normPath()` 仅在 Windows 忽略路径大小写，macOS/Linux 保留大小写精度；
  - `index.html` 默认定位提示改为中性跨平台文案。
- **跨平台同步脚本与文档**：新增纯 LF 换行的 `sync.sh`（macOS / Linux 一键同步部署），同步补齐 `sync.ps1` 的 `CHANGELOG.md` 复制及 `README.md` 三端部署指引。

---

## [v1.2.1] - 2026-11-23

### 修复 (Fixed)
- **修复 Windows 无法唤起 WPS / 默认程序与资源管理器定位的回归问题**：
  - 修复 `main.mjs` 中通过 `spawn(..., { detached: true })` 启动 `pwsh.exe` / `powershell.exe` 时，因 `DETACHED_PROCESS` 导致控制台宿主未执行脚本即静默退出（退出码 0）的问题，改为 `detached: false` + `windowsHide: true`，并结合 `.NET ProcessStartInfo`（`UseShellExecute = $true`）可靠触发 Win32 `ShellExecuteEx`；
  - 新增子进程错误监听、退出码与 CLIXML 错误信息回传、3 秒防阻塞超时保护，以及 `pwsh` 启动失败自动回退至系统 `powershell.exe` 的兜底机制；
  - 资源管理器定位（`/api/action/reveal`）改为直接以 `windowsVerbatimArguments: true` 唤起 `explorer.exe /select,"<path>"`（移除多余 PowerShell 中转与 `windowsHide: true`），兼顾毫秒级响应、特殊字符路径兼容与零命令注入风险；
  - 修复 `resolveWinPowerShellExe()` 在 WindowsApps Store 版 `pwsh.exe`（App Execution Alias）上 `existsSync` 误判失效的问题，改用 `existsSync || lstatSync` 准确识别。

---

## [v1.2.0] - 2026-11-22

### 修复 (Fixed)
- **Word 红头与彩色排版保留**：移除 `styles.css` 中对 `section.docx` 后代元素的 `color: #111827 !important` 强制覆盖，改由页面容器提供默认基色，完整保留红头标题、印章及高亮标注色彩。
- **杜绝同名相近文件静默张冠李戴**：移除后端 `resolveActualPath` 模糊自动替换逻辑，改为严格精确匹配；路径未命中时返回 `exists: false` 及同目录相似候选列表，在前端明确提示并由用户点击确认。
- **PDF 中文 CMap、懒渲染、划词复制与竞态隔离**：
  - 补齐 `pdfjs-dist@3.11.174` 全套 168 个离线 `.bcmap` 文件及 `/api/vendor/cmap` 安全路由，解决非嵌字中文 PDF 丢字问题；
  - 引入 `IntersectionObserver` 可视区懒渲染、`TextLayer` 透明文字层（支持划词复制）、缩放防抖清晰重绘与 `Ctrl/Cmd + 滚轮` 缩放；
  - 新增 `activeRenderToken` 并发取消令牌并在切换时销毁上一个 `PDFDocumentProxy`，彻底杜绝快速切换导致的串页与内存泄漏。
- **Excel 吸顶表头、脱机拖拽与 CSV 编码修复**：
  - 渲染表格时自动将首行提升为 `<thead><th>`，让表头在纵向滚动时真正吸顶；
  - 修复脱机拖拽 Excel/CSV 时未构建 `sheetsMap` 与工作表标签导致的空白 Bug，统一多端表格挂载逻辑；
  - 新增 BOM 检测 + UTF-8 严格校验 + `GB18030` 自动回退解码，兼容无 BOM UTF-8 与中文 GBK/CP936 CSV。
- **公文落款后处理防误伤与换行控制**：缩小 `fixDocxSignatures` 扫描范围至正文末尾 15 个非空段落（排除表格/页眉/页脚/列表及含句中标点的句子），取消激进全局扫描与强制 `nowrap` 溢出。
- **Windows 特殊字符直开与文件访问安全加固**：
  - Windows 下「打开 / 定位 / 复制剪贴板」全面改用 `pwsh`（回退 `powershell.exe`）`-EncodedCommand` + 单引号安全转义，彻底消除 `cmd.exe /c start` 命令注入风险及 `&`、`^`、`%`、`,` 路径断链问题；
  - `/api/file/raw` 与 `/api/file/meta` 补充预览扩展名白名单校验（非白名单返回 HTTP 403）。
- **纯文本预览补齐**：实现 `.txt`、`.md`、`.json`（自动格式化缩进）预览与拖放解析。

### 优化与重构 (Changed & Performance)
- **后端 `fs.watch` 变更追踪 + 热重载状态保持**：新增 `/api/file/watch-state` 内存态监听接口，移除鼠标移入与普通滚轮发请求的事件监听；热重载同一文档时自动保留滚动位置、当前 Sheet 标签与缩放比例。
- **按需懒加载与静态资源内存缓存**：移除 `index.html` 首屏阻塞加载的全家桶 `<script>`，改为按文档类型动态加载；后端对 `vendor/` 与 `cmaps/` 启用进程内存缓存。
- **主题适配与代码瘦身**：移除锁死主题的 `localStorage` 内联覆盖与硬编码视口暗色底色，清理死代码并将纯逻辑抽离至 `lib.mjs`。

---

## [v1.1.0] - 2026-11-22

### 新增 (Added)
- **PDF 纯离线高清流式渲染**：集成 Mozilla PDF.js（`pdf.min.js` + `pdf.worker.min.js`），支持高 DPI Canvas 渲染、白底卡片阴影、自适应视口宽度、缩放控制及悬浮页码徽标。
- **Excel 服务端无损 CJK 解析通道**：新增 `/api/file/spreadsheet` 接口，在 Node.js 侧加载完整版 `xlsx.full.min.js` 解析工作簿（降低浏览器编码乱码风险），并保留前端 SheetJS 自动降级回退能力。
- **自适应动态心跳与热重载**：引入分阶段文件变更检测（活跃期 2.5s / 平稳期 8s / 静置 90s 自动休眠），结合窗口聚焦、页面可见性与交互事件实时感知文件改动并自动刷新。
- **智能文件名路径对齐**：新增 `resolveActualPath()`，当传入路径因标点或空格微小差异未直接命中时，支持在同目录按扩展名与字符相似度匹配候选文件。
- **公文落款排布辅助处理**：新增 `fixDocxSignatures()` 对 `GB/T 9704-2012` 常见成文日期与署名段落进行对齐修正。
- **文件拖放预览**：支持从系统拖入本地 `.docx` / `.xlsx` / `.xls` / `.csv` / `.pdf` 文件进行预览。

### 优化与变更 (Changed)
- **紧凑顶栏与窄屏适配**：顶栏收束至 35px 高度，宽度小于 360px 时自动折叠品牌名称与工具按钮文字，最大化文档阅读区。
- **Excel 白底仿真表格视觉**：统一工作表标签栏与白色网格风格，增加隔行高亮、悬停反馈与长内容单元格自动换行。
- **主题变量同步保活**：补充宿主 CSS 变量同步逻辑，避免重载后丢失基础配色。
- **同步插件元数据与版本**：统一将 `plugin.json`、`sidecars/panel/package.json` 及 `/api/status` 版本更新为 `1.1.0`，补充 `displayName` 与 `repository` 字段。

### 安全与清理 (Security & Chore)
- **移除本机硬编码路径**：清理 `app.js` 中硬编码的本地绝对路径回退逻辑，全部统一通过 Sidecar `/vendor/*` 路由加载。
- **精简仓库体积**：清理未引用的重复大文件（`vendor/pdf.worker.js`、`vendor/xlsx.mini.min.js`）及根目录临时调试截图。
- **彻底清理历史测试文件**：从 Git 全历史中移除早期调试提交的测试公文 `.docx`，确保仓库历史洁净。

---

## [v1.0.0] - 2026-10-10

### 新增 (Added)
- **Antigravity Sidecar 扩展基础架构**：完成 `plugin.json`、`sidecars/panel/sidecar.json`、`main.mjs` 后端服务与辅助侧边栏前端骨架搭建。
- **Sidecar 胶囊 URL 路由**：支持 `sidecar://qy-office-viewer/panel/?file=<encoded-path>` 直达预览，自动过滤非 Office 文件。
- **Word（`.docx`）离线渲染引擎**：集成 `docx-preview` 与 `JSZip`，支持多页白底纸张仿真、横向全宽自适应缩放、`ResizeObserver` 动态响应与缩放工具栏。
- **Excel 表格初版预览**：集成 SheetJS（`xlsx.mini.min.js`）实现基础表格读取与多工作表切换。
- **系统原生联动（P0）**：
  - 非阻塞极速唤起系统默认程序打开文档（支持 Windows / macOS / Linux）；
  - 在系统文件管理器中高亮定位目标文件；
  - 跨平台剪贴板路径复制（含系统原生命令兜底）；
  - 打开与定位操作采用静默触发，减少多余弹窗打扰。
- **部署辅助**：新增 `sync.ps1` 本地同步脚本与插件 SVG 矢量图标（`assets/logo.svg`）。
