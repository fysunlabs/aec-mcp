# aec-browser —— 宿主自有浏览器驱动（T-H2）

X / 微信公众号 / 抖音包共用的 CDP/Playwright 连接核。只做「连接 + typed 错误分类」；
域名逻辑（登录态/编辑器/风控/回读）归各域工具（`wechat.mp.browser` 等）。

## 安装

```bash
aec tool install --source host-tools/aec-browser --entrypoint aec-browser.mjs --confirm
```

字节内容寻址到 `~/.config/aec/tools/aec-browser/<version>/<digest>/`；`aec tool health` 会跑
`entrypoint --health`。

## 包脚本复用方式

设置环境变量指向已安装 entrypoint（或工具目录）：

```
AEC_BROWSER_TOOL=/…/tools/aec-browser/<version>/<digest>/aec-browser.mjs
```

包脚本 `import(AEC_BROWSER_TOOL)` 即获得 `connectBrowser / resolveChromium / browserHealth /
withPage / browserError / cdpUrlOf`。未安装时各包回退自带实现（旧路径 byte-compat）。

## 前置条件（与 AEC_HOST_BROWSER.md 一致）

- Chrome/Edge 带 `--remote-debugging-port=9222`（独立 profile，不要用主 profile）；
- 宿主 Node 环境可解析 playwright-core（`npm i playwright-core` 或 `AEC_PLAYWRIGHT_CORE` 绝对路径）；
- 凭据纪律：本工具不读/不存/不打印任何凭据；登录态在宿主 Chrome profile 里，
  引用只存 profile_ref/secret_ref，明文禁止写入包/DB/日志。

## typed 错误码

`browser_module_missing` / `cdp_unreachable` / `navigation_failed` /
`login_required` / `risk_control_stop` / `editor_not_found` / `upload_failed` /
`publish_confirm_required` / `publish_readback_mismatch`
（后六类由域工具抛出，本驱动集中定义词表。）

全部错误「如实停下问人」：不降级、不伪造成功、不重试风控、不代输验证码。
