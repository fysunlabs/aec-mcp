#!/usr/bin/env node
// aec-browser 工具 entrypoint（Host Tool Store 管理；`aec tool health` 调 --health）。
// 库调用方（包脚本/wechat 工具经 AEC_BROWSER_TOOL）import 本文件即获得全部驱动导出。
import { browserHealth, BROWSER_DRIVER_VERSION, cdpUrlOf, ERROR_CODES } from './browser-driver.mjs';

export * from './browser-driver.mjs';
export { BROWSER_DRIVER_VERSION, ERROR_CODES, cdpUrlOf };

const isMain = process.argv[1] && (process.argv[1].endsWith('aec-browser.mjs'));

if (isMain) {
  if (process.argv.includes('--health')) {
    const health = await browserHealth(process.env);
    process.stdout.write(JSON.stringify(health) + '\n');
    process.exit(health.ok ? 0 : 3);
  } else {
    process.stdout.write(JSON.stringify({
      tool: 'aec-browser', version: BROWSER_DRIVER_VERSION,
      usage: 'aec-browser.mjs --health [--cdp-url 由 AEC_HCP_CDP_URL / AEC_X_CDP_URL 提供]',
      codes: ERROR_CODES,
    }) + '\n');
  }
}
