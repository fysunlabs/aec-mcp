# wechat.mp.browser —— 微信公众号后台浏览器适配器（T-H2）

公众号后台（mp.weixin.qq.com）的草稿→发布→回读全链路，补齐浏览器兜底路径的
发布后回读纪律（wechat-package-audit §4.2）。

## 安装

```bash
aec tool install --source host-tools/wechat-mp-browser --entrypoint wechat-mp-browser.mjs --confirm
```

## 前置条件

- Chrome 带 `--remote-debugging-port=9222`（独立 profile），使用者本人已在该 profile 扫码登录公众号后台；
- playwright-core 可解析（与 aec-browser 同源），或 `AEC_BROWSER_TOOL` 指向已安装的
  aec-browser 工具（共享连接核与 typed 错误）；
- 凭据纪律：只读 `AEC_WECHAT_MP_CREDENTIAL_FILE`（0600，仅 `profile_ref`/`expires_at`
  引用）；绝不读/写/打印明文 cookie/密码/验证码；登录态只活在宿主 Chrome profile。

## CLI 契约

```bash
wechat-mp-browser.mjs --health
wechat-mp-browser.mjs draft   --title <t> --article <md> --visuals <dir> [--require-cover] --out publish.json
wechat-mp-browser.mjs publish --draft-id <id> --confirm-quote "<用户确认原话>" --title <标题> \
                              [--evidence <dir>] [--qr-timeout-ms 300000] [--allow-notify-unknown] --out publish.json
wechat-mp-browser.mjs readback --publish-id <id> --title <标题> --evidence <dir> --out readback.json
```

- `publish` 无 `--confirm-quote` → typed `publish_confirm_required`（发布必须 confirmed_by=user，不静默发布）；
- **发表三站**（Phase1-02 编码 T-H2 真机链）：`button.mass_send` → 对话框1「发表」（先驱动
  **群发通知 toggle OFF**，用户偏好）→ 对话框2「继续发表」→ 微信验证 QR（全文档
  `img[src*=qrcode]` 扫描，出码截图存证并挂起等扫码）→ `masssend` 回执取 msgid → 自动 readback。
  逐站缺失 → typed `publish_station_missing`（不猜按钮）；
- **通知纪律**：toggle 全候选面落空 → typed `notification_toggle_not_found`，**不放行 masssend**
  （用户偏好 OFF 且无法确认时只允许保存草稿）；`--allow-notify-unknown` = 用户明确授权
  「接受通知状态未知」才继续，回执如实记录 `notify_state=unknown`；命中但点击后仍 ON →
  typed `notification_toggle_undriven`；
- **QR**：出码无回执超时 → typed `qr_scan_timeout`；未出码 → `qr_not_shown`；回执 `ret≠0` →
  `masssend_rejected`（不伪造成功）；
- **封面**（draft）：有配图时走 T-H2 §封面配方（Vue 组件方法链），`--require-cover` 下
  封面未设置 → typed `cover_not_set` fail-closed；保存后 `appmsg?action=list_ex` 复核
  has_cover（JSON 端点 best-effort，live gate 校准点）；
- **进程收尾**（T-H2 教训）：CLI 回执落盘后 `process.exit`，不再因 CDP 连接挂起；
- `readback` 找不到标题 → typed `publish_readback_mismatch`（不伪造成功），命中则截图存证；
- 风控信号（验证码/滑块/异地/限流）→ typed `risk_control_stop`：立即停、不重试、不换号、不代输。

## 真机门（如实标注）

SEL 选择器集中 `SEL` 常量一处；真实后台校准属 T-H2 live gate（有 CDP+登录态：
微信草稿→发布→回读），本会话无真实微信登录态，**pending_user**。
