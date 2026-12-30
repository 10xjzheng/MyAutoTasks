# autoScan

基于 Hamibot（Auto.js 风格）的微信自动化脚本：手机解锁并登录微信后运行，通过 wxScan 接口依次发起 4 项扫码授权，前三项结束后自动切换微信账号，再完成第 4 项。二维码由用户使用手机扫码，脚本只负责页面跳转与点击。

## 执行流程

1. 初始化：`wechat.init()` 创建悬浮窗并等待无障碍服务。
2. 依次处理 `PLAN` 中的 4 项任务：

   | 序号 | 类型 | 说明 |
   | --- | --- | --- |
   | 1 | `MCN_MINGYUAN_DATA_COLLECT` | MCN 机构采集 |
   | 2 | `PARTNER_MINGYUAN_DATA_COLLECT` | 服务商采集一 |
   | 3 | `PARTNER_CHENGGUO_DATA_COLLECT` | 服务商采集二 |
   | 4 | `MCN_MINGYUAN_PUBLISH_VIDEO` | MCN 机构发布（切号后执行） |

3. 每项任务：`POST /api/agent/scan/start` 发码 → 微信内扫码并识别页面（服务商平台点“允许”，MCN 机构点第一条 MCN 账号头像后左滑返回）→ 长轮询 `GET /api/agent/scan/:sessionId` 直到终态。轮询返回 `NEED_SELECT_ENTERPRISE`（点“允许”后出现“请选择本次授权的企业”页）时，按当前任务 `PLAN.enterprise` 在列表中点选对应企业（明源 / 橙果）后继续轮询确认。
4. 第 3 项与第 4 项之间调用 `switchWeChatAccount()`：设置页左滑找到“切换账号”，选择“当前使用”下方的账号并等待回到首页。
5. 结束：`wechat.finish()` 在悬浮窗与 toast 中展示已确认数量或停止原因。

关键状态处理：

- `CONFIRMED` / 授权成功；`EXPIRED`（二维码失效）时随机停顿后重新发码，最多重试 1 次；`ACCOUNT_MISMATCH`、`RISK_PAGE`（微信出现“环境异常/操作频繁”等风控提示）直接停止整条流程。
- `NEED_SELECT_ENTERPRISE`：在“请选择本次授权的企业”页等待匹配当前任务的企业选项（最多 15 秒，期间同样探测风控关键词），点击后重新给一轮查询时限继续轮询到 `CONFIRMED`；找不到选项或点击失败时本项记为需要选择企业并继续下一项，出现风控提示则按 `RISK_PAGE` 停止整条流程。
- 第 1 项任务后首次冷却 20–60 秒，其余任务间冷却 30–90 秒；二维码失效重发前停顿 8–20 秒，避免机械节奏。

## 文件职责

| 文件 | 职责 |
| --- | --- |
| `entry.js` | 编排入口。定义 `PLAN` 与 `runPlan()`：发码、轮询状态机、过期重试、冷却、切号时机、风控中止；`main()` 负责初始化与收尾。 |
| `wechat.js` | 微信 UI 自动化模块。包含 `Control`（暂停/停止/计时）、`Panel`（悬浮窗）、`Touch`（拟人化触摸）、`WeChat`/`Search`（控件定位）、以及打开微信、扫码授权、账号切换等对外方法。 |
| `scan-api.js` | wxScan 接口适配。只负责单次 HTTP 请求与响应契约校验（类型、会话 ID、状态、`notify` 等），不编排流程、不重试。 |
| `build.js` | 打包脚本：把三个 CommonJS 模块拼成 Hamibot 在线编辑器可直接运行的单文件 `dist/main.js`（不解析/转换源码，保留 XML 布局语法）。 |
| `dist/main.js` | 构建产物，也是实际上传到 Hamibot（devscript `6b2e1307ca3017abb9f10389`）的唯一文件。 |
| `hamibot.config.json` | Hamibot 助手插件的本地配置，`fileMark.scriptFile` 指向 `dist/main.js`。 |
| `tests/wechat-module.test.js` | 用虚拟时钟与桩模拟微信页面/控件/手势，验证扫码、过期、风控、点击抖动、切号、暂停等行为。 |
| `tests/orchestration.test.js` | 验证 4 项编排、长轮询时限、过期重试、通知失败、冷却、账号校验与中止边界。 |
| `tests/scan-api.test.js` | 验证接口请求构造、响应校验、失败分支、超时与取消。 |
| `tests/build.test.js` | 验证打包入口执行、模块缓存、XML 保留及构建失败清理。 |
| `docs/autoScan-flow.*` | 当前打包流程的流程图（json 源 + svg/png 导出）。 |

## 代码设计

**模块化 + 单文件打包**
源码拆成 `wechat` / `scan-api` / `entry` 三个 CommonJS 模块（`require('./wechat')`、`require('./scan-api')`），`build.js` 生成一个带简易模块加载器的 IIFE 单文件，既便于分模块维护和单测，又能直接粘贴/上传到 Hamibot 运行。`entry.main()` 只在最后 `load("entry").main()` 时执行一次，引入模块本身没有副作用。

**Control：暂停、停止与计时**
- 暂停立即生效：所有等待都走 `Control.wait()`，内部按 150ms 切片并轮询暂停状态；暂停期间不计入各步骤超时（`activeNow()` 扣除暂停时长）。
- 用户点退出时置停止标记，`checkpoint()` 调用 `hamibot.exit()` 退出；中断异常（`Interrupted`）一律向上抛出，不吞掉。

**Panel：悬浮窗**
只展示当前步骤文案和暂停/退出按钮；按住机器人图标或状态文字区域可上下拖动浮窗（x 固定贴左，y 限制在屏幕内）。控件操作前通过 `Panel.withHidden()` 临时把悬浮窗缩为 0×0 并设为不可触摸，避免遮挡或抢占点击，结束后恢复。等待扫码期间悬浮窗保持可见（用户需要看到状态和暂停按钮）。

**Touch：拟人化触摸**
- 所有点击走物理触摸 `press(x, y, 60–180ms)`，无障碍 `click()` 仅作罕见兜底。
- 落点：每个控件按矩形缓存一个“锚点”（中心附近 ±15% 尺寸、最多 ±20px 的随机偏移），每次点击 = 锚点 + 二维高斯抖动（半径 ≤6px），且始终在控件内缩范围内；不再均匀撒满整个控件。
- 滑动：起止点、时长、弧线随机；路径沿二次贝塞尔曲线，时间映射用 smoothstep（先加速后减速的钟形速度曲线）。
- 左滑返回：`edgeBack()` 从屏幕左边缘向右滑一小段模拟系统返回手势，用于 MCN 授权完成后返回，不再点击“完成”。

**Search / WeChat：控件定位**
选择器只查询微信包名下的控件，且要求 `boundsInside` 屏幕范围，避免误命中其他窗口。点击前先收起悬浮窗并重新定位目标，读取失败时短暂随机等待后重试一次。

**等待分布：对数正态 + 长尾**
- 步骤间停顿 `waitBetweenSteps()`：对数正态（中位数 3.5s，σ=0.4，钳制 2.2–15s），多数在 2–5s，偶发“走神”长尾。
- 轮询间隔 `pollDelay()`：对数正态（中位数约 0.95s，钳制 0.6–1.8s）；等待类轮询附带按次数递增的退避，避免固定节奏的高频查询。

**风控与异常**
- 等待扫码期间定时探测页面关键词（环境异常、操作频繁、账号异常等），命中即返回 `RISK_PAGE` 由编排层停止整条流程。
- 过期流程逐次 `back()` 前都确认微信仍在前台，连续返回超过上限或无法确认时停止，避免在别的应用里按返回。
- `scan-api` 对每个响应做严格契约校验（字段、类型、状态一致性），发码结果未知时标记 `outcomeUnknown`，交由编排层提示人工检查。

## 开发

```bash
# 运行全部测试（每个文件独立执行）
for f in tests/*.test.js; do node "$f"; done

# 打包生成 dist/main.js
node build.js

# 上传到 Hamibot devscript（成功返回 HTTP 204）
curl -X PUT 'https://api.hamibot.cn/v1/devscripts/6b2e1307ca3017abb9f10389/files' \
  -H "Authorization: token <hamibot-assistant.apiToken>" \
  -H 'User-Agent: hamibot-assistant 0.7.5' \
  -F 'file=@dist/main.js;type=application/javascript;filename=main.js'
```

改代码后需重新 `node build.js` 并上传 `dist/main.js`；token 保存在 Cursor 用户配置 `hamibot-assistant.apiToken` 中（不要提交到仓库）。接口地址默认 `http://10.11.29.19:3100/wxScan`，可用 Hamibot 环境变量 `apiBaseUrl` 覆盖。
