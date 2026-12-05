# YouTube /oops 账号切换助手

当浏览器中默认的 Google 账号（`authuser=0`）在 YouTube 被限制并跳转到 `youtube.com/oops`（「由于以前的账号问题，你无法创建新账号」），导致页面右上角头像菜单丢失、无法切换到其他已登录账号时，本油猴脚本可以在页面中注入切换面板，帮助你通过官方认证链路可靠切换到其他可用 Google 账号。

## 一键安装

- **Tampermonkey / Violentmonkey 直链安装**：  
  [点击安装 `youtube-oops-account-switcher.user.js`](https://raw.githubusercontent.com/Noctyn/youtube-oops-account-switcher/main/youtube-oops-account-switcher.user.js)

### 注意事项
1. **Chrome / Edge 权限**：如安装后脚本未运行，请右键 Tampermonkey 图标 → **管理扩展程序** → 开启 **允许用户脚本（Allow User Scripts）**（旧版浏览器则在扩展页面右上角开启 **开发者模式**）。
2. **跨域权限确认**：脚本首次读取已登录 Google 账号列表时，Tampermonkey 会弹窗请求访问 `accounts.google.com`，选择 **始终允许（Always allow）** 即可；若拒绝，脚本仍可使用手动输入编号/邮箱的方式切换。

## 主要功能

- **自动识别已登录 Google 账号**：通过 `accounts.google.com/ListAccounts` 列出当前浏览器已登录的所有账号名称、邮箱与槽位编号（`#0`、`#1`…），高亮显示「当前使用中」与「默认」账号，点击即可切换。
- **官方 `ServiceLogin` + `SetSID` 持久化切换**：通过 `ServiceLogin?service=youtube&passive=true&sacu=1` 经由 `accounts.youtube.com/accounts/SetSID` 刷新 YouTube 会话 Cookie（`LOGIN_INFO`），切换后刷新或跳转新页面不会退回原账号。
- **自动清洗残留 `authuser` 参数**：构造 `next=` 回跳地址时自动移除旧 URL 中的 `authuser`、`pli`、`action_handle_signin` 等参数，避免切号后被旧查询参数重新拉回原账号。
- **`/oops` 自动切换与防死循环保护**：支持勾选「下次遇到 `/oops` 时自动切换到指定账号」，并内置 15 秒 `sessionStorage` 防死循环保护——若目标账号同样触发 `/oops`，会自动暂停跳转并给出提示。
- **任意 YouTube 页面随时切号**：在正常 YouTube 页面按 `Alt + Shift + A` 或通过 Tampermonkey 扩展菜单即可弹出切换面板，也可直接在扩展菜单中一键点击目标账号切换。
- **Trusted Types 安全兼容**：全程使用标准 DOM API 创建元素（零 `innerHTML`），兼容 YouTube 严格的浏览器内容安全策略（CSP）。

## 权限说明

| 声明 | 用途 |
| --- | --- |
| `GM.getValue` / `GM.setValue` | 本地保存目标账号、切换模式及是否自动切换等偏好配置 |
| `GM.xmlHttpRequest` + `@connect accounts.google.com` | 拉取当前浏览器已登录的 Google 账号列表 |
| `GM_addStyle` | 注入切换面板及弹窗的隔离样式 |
| `GM_registerMenuCommand` | 在扩展菜单中注册切换面板、账号直切与默认账号设置入口 |
| `unsafeWindow` | 读取 YouTube 页面 `ytcfg.get('SESSION_INDEX')` 以标出当前活跃账号 |

## 许可与兼容

- 支持 Chrome、Edge、Firefox（Tampermonkey / Violentmonkey），同时适配桌面端 `www.youtube.com` 与移动端 `m.youtube.com`。
