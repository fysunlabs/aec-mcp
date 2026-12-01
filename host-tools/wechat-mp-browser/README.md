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
wechat-mp-browser.mjs draft   --title <t> --article <md> --visuals <dir> --out publish.json
wechat-mp-browser.mjs publish --draft-id <id> --confirm-quote "<用户确认原话>" --out publish.json
wechat-mp-browser.mjs readback --publish-id <id> --title <标题> --evidence <dir> --out readback.json
```

- `publish` 无 `--confirm-quote` → typed `publish_confirm_required`（发布必须 confirmed_by=user，不静默发布）；
- `readback` 找不到标题 → typed `publish_readback_mismatch`（不伪造成功），命中则截图存证；
- 风控信号（验证码/滑块/异地/限流）→ typed `risk_control_stop`：立即停、不重试、不换号、不代输。

## 真机门（如实标注）

SEL 选择器集中 `SEL` 常量一处；真实后台校准属 T-H2 live gate（有 CDP+登录态：
微信草稿→发布→回读），本会话无真实微信登录态，**pending_user**。
