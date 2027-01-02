# 中转站签到插件使用说明

[返回首页](../README.md) · QQ 交流群：972915804

这里保留各站点绑定、完整指令、浏览器验证环境和配置说明。首次安装可先看首页。

## 相对上游新增

- 同一份代码兼容 Yunzai NG（宿主依赖收进 `host/` 适配层）
- **OpenMinds**（openminds.one）：邮箱密码登录与自动续期，独立每日补额；只领取每日额度，不代领邀请奖励。
- **bytejump**（ai.ajaxws.xyz）：邮箱密码登录、自动续期与每日签到。
- **羊驼中转站**（a.yt8.top）：邮箱密码登录与自动续期，独立每日签到；按站点状态避免重复领取。
- **AI福利站**（apifuli.com）：邮箱密码登录、自动续期和每日签到，奖励与余额按站点人民币单位显示；只在私聊补发凭据。
- 新增 **OpenAstra** 邮箱密码绑定、网页登录态自动续期与 New API 每日签到；新增 **Sub2API** 站点与 `#中转添加刷新令牌`：邮箱密码或 refresh_token 绑定，续期不开浏览器
- **AgentRouter**（`agentrouter.org` / `*.air-outer.com`）：邮箱站内密码登录签到。官方域名遇到代理或滑动验证问题时，可用 `#中转添加邮箱 https://ps.air-outer.com` 重新绑定国内备用域名并直连。
- **OmniAI**（sub.omniai.cc）：支持邮箱密码绑定、自动续期和独立日历签到；已签不重复领取，奖励按站点实际返回的美元额度显示。
- **星驰 API**（xingchiapi.com）：支持邮箱密码或 L 站登录后的 refresh_token 绑定，自动读取用户 ID、续期、签到与查询真实余额。
- **ChatflowsAI**（ai.chatflowsai.com）：支持每日签到，自动签到独立安排在每天北京时间 **12:10 后**，其他站点保持原定时；午后重启可补签。手动 `#中转签到` 可领取站点当前周期奖励。
- **apikey.casa**：支持邮箱密码自动登录和续期，也兼容 Auth token 绑定，每日签到与已签状态查询；奖励直接按美元显示，已签到不重复领取。
- **UltraRouter**（ultrarouter.org）：支持每日签到、今日奖励与已签状态查询；已绑定账号无需重新添加。
- 新增 **薄荷公益站**（up.x666.me）：`#中转添加cookie 地址 auth_token值` 绑定，签到即转盘抽奖，奖励按「次」展示
- **Turnstile 改为断开调试连接后由页面自治过码**（CDP 连着必被判自动化），三个平台都能自动勾选：
  Windows 走 user32 真实指针，有桌面的用本机指针，无桌面 Linux 自动拉 Xvfb + xdotool
- **图形验证码自动识别**（ddddocr），答错自动换码重试
- 过码失败定性到具体原因（内核过旧 / 出口 IP 被风控 / 站点挂 WAF）并留档截图
- 浏览器档案占用自愈、锅巴配置面板、new-api 网页会话（`authMode: session`）

## 安装

在 Yunzai 根目录执行（三个源内容相同，任选一个，推荐国内的）：

**gitcode（国内直连最快）**
```bash
git clone --depth=1 https://gitcode.com/ccxhan/relay-checkin-plugin ./plugins/relay-checkin-plugin
```

**gitee（国内）**
```bash
git clone --depth=1 https://gitee.com/longhengmu/relay-checkin-plugin ./plugins/relay-checkin-plugin
```

**GitHub**
```bash
git clone --depth=1 https://github.com/cchanlan/relay-checkin-plugin ./plugins/relay-checkin-plugin
```

重启即可，依赖蹭 Yunzai 自带的。

### 人机验证（Turnstile）的运行环境

过码要在真实显示环境里用**系统级指针**勾选复选框（CDP 注入的点击一律被判自动化），
各平台的准备工作不同：

| 系统 | 要装什么 | 说明 |
| --- | --- | --- |
| 无桌面 Linux | `apt install -y xvfb xdotool` | 自动拉虚拟屏，全程无人值守 |
| 有桌面 Linux | `apt install -y xdotool` | 用本机桌面，勾选时会短暂占用鼠标 |
| Windows 10 / 11 | 无需安装 | 用系统自带 PowerShell 调 user32 指针。要在**已登录的桌面会话**里跑 Yunzai，装成 Windows 服务会起不来浏览器 |
| macOS | — | 没有免安装的指针工具，需要自己在弹出的窗口里点一下 |

还必须有较新的 Chrome / Edge：Turnstile 拒绝过旧内核，而 Puppeteer 自带的 Chromium 往往是数年前的
构建（实测 Chromium 101 点完只回 `600010`，换 Chrome 152 立刻签发 token）。装好后插件自动选版本最高
的那个，也可用 `browser.executablePath` 指定。Debian / Ubuntu 服务器：

```bash
curl -fsSL https://dl.google.com/linux/direct/google-chrome-stable_current_amd64.deb -o /tmp/chrome.deb && apt install -y /tmp/chrome.deb
```

### 图形验证码（可选）

部分 NewAPI 魔改站签到要填图形码，装了才能自动识别：

```bash
cd plugins/relay-checkin-plugin
python3 -m venv .venv && .venv/bin/python -m pip install ddddocr   # Linux / macOS
py -m venv .venv && .venv\Scripts\pip install ddddocr              # Windows
```

Python 3.14 上 `venv` 建完可能没有 `pip`（自带的旧版 pip 与 3.14 不兼容），装了
[uv](https://github.com/astral-sh/uv) 就换 3.13 环境：
`uv venv --python 3.13 .venv && uv pip install --python .venv/bin/python ddddocr`

### 装在 Yunzai NG 上

在 NG 主目录执行（三个源内容相同，任选一个）：

**gitcode（国内直连最快）**
```bash
git clone --depth=1 https://gitcode.com/ccxhan/relay-checkin-plugin ./plugins/relay-checkin-plugin
```

**gitee（国内）**
```bash
git clone --depth=1 https://gitee.com/longhengmu/relay-checkin-plugin ./plugins/relay-checkin-plugin
```

**GitHub**
```bash
git clone --depth=1 https://github.com/cchanlan/relay-checkin-plugin ./plugins/relay-checkin-plugin
```

装依赖（NG 侧没有现成依赖可蹭）：

```bash
# puppeteer 只用于过码，出图走内核渲染器，可跳过 Chromium 下载
PUPPETEER_SKIP_DOWNLOAD=1 npm install --prefix ./plugins/relay-checkin-plugin
```

Windows PowerShell 在 NG 根目录执行：

```powershell
$env:PUPPETEER_SKIP_DOWNLOAD = "1"
npm install --prefix ./plugins/relay-checkin-plugin
Remove-Item Env:PUPPETEER_SKIP_DOWNLOAD
```

安装后按原有托管方式重启 NG。

NG 侧另有面板配置与 `ctx.cron` 定时（改 cron 立即生效），出图交给渲染器插件。

## 指令

```
#中转添加 站点地址 [令牌]        可只发地址，bytejump、OpenMinds、羊驼中转站、AI福利站、OpenAstra、轻享AI 和 casa 按提示私聊补邮箱密码
#中转添加 apikey.casa 邮箱 密码   casa 邮箱登录，也可只发地址后按提示补发
#中转添加邮箱 apikey.casa 邮箱 密码         apikey.casa 自动登录与续期（建议私聊）
#中转添加 https://apikey.casa <Auth token>   apikey.casa 手动令牌绑定
#中转添加cookie 站点地址 session  只认网页会话的魔改站
#中转添加cookie 站点地址 auth_token值   薄荷公益站（up.x666.me），签到带转盘抽奖
#中转添加邮箱 站点地址 邮箱 密码   bytejump / OpenMinds / 羊驼中转站 / AI福利站 / OpenAstra / AgentRouter / Sub2API / apikey.casa
#中转添加刷新令牌 站点地址 令牌     Sub2API，L 站登录或过不去码时用

#中转签到 [序号]     不带序号签全部
#中转查询           余额
#中转列表           各账号余额、今日状态、定时开关
#中转删除 序号
#中转定时 开/关 [序号]

#中转开启群推送 / #中转关闭群推送    群管理用，把本群设为定时结果推送目标
#中转帮助  #中转插件更新
```

同一站点可绑多个账号（按站点用户 ID 区分）；添加成功会自动签一次。所有 `#中转xxx` 都兼容
`#中转站xxx` 写法。群里发含令牌的指令会自动尝试撤回，列表图里令牌打码。

## AnyRouter（anyrouter.top）

站点已升级 New API；签到使用 `/api/user/checkin`，旧 `/api/user/sign_in` 与旧 session 不再用于官方站。

1. 在浏览器登录 `https://anyrouter.top`，打开“安全与访问”（`/security`）中的“访问令牌”。
2. 创建专用访问令牌，选择 `profile:read`、`wallet:read`、`wallet:write` 权限，分别用于读取资料、查询签到状态、执行签到；不需要管理或账号删除权限。不要使用模型调用 API Key，也不要继续复制旧 session。
3. 私聊机器人发送（令牌不带 `Bearer` 前缀）：

   ```text
   #中转添加 https://anyrouter.top 访问令牌
   ```

站点用户 ID 会自动读取。同一站点与用户 ID 会更新原账号，保留列表记录和定时开关；无需先删除旧绑定。
旧 session 条目不会被静默删掉或误记为签到成功，会提示重新绑定访问令牌。
令牌过期、撤销或缺少权限时需重新生成并用同一指令更新。若令牌有有效期，请选适合自动签到的期限。

签到先查询今日状态，已签到则不再提交；领取 POST 只发送一次。响应丢失时仅以只读状态复核，不能确认就不记成功。
原阿里云 WAF 的浏览器取 Cookie 能力仍保留，访问令牌不会被写入 session Cookie；其他未迁移 AnyRouter 镜像继续走原协议。

## 每日抽奖

兼容同源福利中心接口的NewAPI站点，会在签到结束后自动领取每日抽奖。
不限定站点域名，无需额外指令；添加账号、手动签到和定时签到都支持。

[签到与抽奖批注明细示例（模拟数据）](images/daily-lottery.png)

- 只处理每日抽奖，不调用可能扣余额的幸运签到、猜数字、老虎机或水果机。
- 同一站点只显示一条记录，批注分行列出签到和每日抽奖各自的结果、奖励；绿字“本次”奖励合并本轮两项所得（签到在更早轮次完成时显示“今日”合计），余额显示最终余额。抽奖不参与签到奖励的余额差复核。
- 每次先读站点的今日抽奖状态（兼容`Done`和`done`）；已抽过不再提交。
- 状态不明确，或站点明确提示抽奖需扣费时，不发起领取。
- 领取POST始终单次；响应丢失时只复查状态，无法确认则显示“抽奖未确认”。
- 没有福利接口的站点保持原展示，探测结果缓存6小时；临时网络错误不会永久禁用探测。
- 如果同时配置了跳过清单，命中的账号不执行每日抽奖；余额查询、账号列表不会触发抽奖。

## 轻享AI

私聊机器人发送 `#中转添加 https://gogo.aiqingxiang.xyz/check-in`，也可用 `#中转添加邮箱 gogo.aiqingxiang.xyz`。
收到提示后，在同一条私聊消息里发送 `邮箱 登录密码`，中间用一个空格分隔。无需填写用户 ID 或令牌。

绑定成功会自动尝试签到一次，后续沿用普通每日定时，登录到期后自动续期。发送 `#中转列表` 查看序号和定时状态，
用 `#中转签到 序号` 手动签到。已签时不会重复领取。签到奖励按站点实际返回金额显示，锦鲤奖励单独提示。
插件只签当天，不会消耗余额或补签卡补签。

## OmniAI（sub.omniai.cc）

私聊机器人发送：

```text
#中转添加邮箱 https://sub.omniai.cc
```

按提示单独发送 `邮箱 登录密码`（中间一个空格）。也可使用完整指令
`#中转添加邮箱 https://sub.omniai.cc 邮箱 登录密码`。绑定地址填写上面的站点根地址，去掉浏览器地址后的 `/dashboard`。
站点用户 ID 会自动获取，无需手填令牌。绑定成功自动签到一次，之后使用已有的定时签到；
手动签到用 `#中转签到`，查看账号用 `#中转列表`。

插件先刷新登录凭据，刷新失效后使用保存的邮箱密码重新登录。OmniAI 的“每日签到”是独立日历服务，
插件按其状态判断可领、已签或暂停；奖励只显示实际领取金额，账户余额另外查询，不用月累计或明日预计金额代替。
连续签到、漏签及每月重置后的奖励均由站点计算，插件不写死金额。领取结果不明时会查询状态确认，不自动重复领取。

## bytejump（ai.ajaxws.xyz）

私聊机器人发送：

```text
#中转添加邮箱 https://ai.ajaxws.xyz
```

收到提示后，继续私聊发送 `邮箱 登录密码`。也支持 `#中转添加 https://ai.ajaxws.xyz`，按提示补发邮箱和登录密码。
请使用本站注册的邮箱和登录密码，不是邮箱授权码、API 密钥或 Cookie；请勿在群聊发送密码。

绑定成功后会立即尝试签到，后续按插件定时设置自动签到；登录凭据自动续期。
已签到不会重复领取，奖励以站点实际返回为准，余额按美元显示。
如开启登录人机验证或二次验证，请先到站点处理，再重新绑定。

## 羊驼中转站（a.yt8.top）

已在官网注册的账号可私聊机器人发送：

```text
#中转添加 https://a.yt8.top
```

也支持 `#中转添加邮箱 https://a.yt8.top`，或使用签到页地址 `https://a.yt8.top/checkin`。
按提示仅在私聊补发 `邮箱 登录密码`，也可使用完整指令
`#中转添加邮箱 https://a.yt8.top 邮箱 登录密码`。请勿在群聊发送密码。

本站是 Sub2API 定制站，登录需要站点 Turnstile 人机验证，沿用插件已有的浏览器登录方案；
无法完成验证时会明确报错，不能保证所有服务器出口均可登录。绑定成功后立即尝试签到，
后续使用 `#中转签到` 或已有每日定时签到；访问令牌到期优先自动刷新，刷新失败才尝试已保存的邮箱密码重新登录。

签到使用 `GET /api/v1/user/checkin/status` 查询今日状态、`POST /api/v1/user/checkin` 领取，
奖励与余额按站点返回的美元金额显示；已签到不会重复领取，未签时展示的今日奖励只作为可领金额，
不当作已到账。领取结果不明时只查询状态复核，不自动重复提交。邮箱密码及轮换凭据保存在插件本地账号数据中，请妥善保护。

## OpenMinds

已在官网注册的账号可私聊机器人发送（无需站点用户 ID）：

```text
#中转添加 https://openminds.one
```

也支持 `#中转添加邮箱 https://openminds.one` 和完整每日领取页 `https://openminds.one/claim/`。
按提示仅在私聊补发 `邮箱 登录密码`。请先自行阅读并确认官网登录协议；登录需要站点人机验证时，
沿用插件已有浏览器登录方案，无法完成验证会明确报错，不能保证所有服务器出口均可登录。
绑定成功后立即尝试领取，后续使用 `#中转签到` 或已有每日定时签到；访问令牌到期优先自动刷新，
刷新失败才尝试已保存的邮箱密码重新登录。

本站每天北京时间 0 点刷新，每日免费额度按站点规则**补满到当天目标，不累积**。
结果只展示接口确认的实际到账美元金额，不把目标额度、预计可领或永久额度当作新增奖励；
余额已满时不重复领取，显示“余额已满”。仅领取每日额度，不自动领取邀请奖励、不抢福利码。
Cookie、模型 API Key 和刷新令牌不作为本站绑定入口。请勿在群聊发送邮箱密码。

## AI福利站

私聊机器人发送：

```text
#中转添加 https://apifuli.com
```

也支持 `#中转添加邮箱 https://apifuli.com`，或使用签到页地址 `https://apifuli.com/checkin`。
随后按提示私聊发送 `邮箱 登录密码`，无需填写用户 ID；请勿在群聊发送邮箱密码。
绑定成功会尝试首签，之后可用 `#中转签到` 手动签到，用 `#中转定时 开` 开启每日签到。
登录态会自动续期；站点开启额外登录验证或账号要求二次验证时，会提示到网页检查，不会反复尝试密码。

签到、连续签到进度和奖励由站点决定，插件只领取当天签到，不使用兑换码、补签或其他付费功能。
奖励与余额按站点网页的人民币单位显示（`¥`），未签到时的预计奖励不算作已到账；
签到响应丢失只复查状态，不重复提交。邮箱密码及轮换凭据保存在插件本地账号数据中，请妥善保护。

## OpenAstra

OpenAstra 使用邮箱和站内登录密码。可私聊机器人发送：

```text
#中转添加 https://www.openastra.cloud/profile
```

也可使用 `#中转添加邮箱 https://www.openastra.cloud/profile`。插件会把个人页地址归一到官网根地址；
按提示私聊发送 `邮箱 登录密码`，站点用户 ID 自动读取。绑定成功会立即尝试签到，之后沿用已有每日定时签到。
不要在群聊中发送邮箱密码。

OpenAstra 使用 New API 的邮箱登录、签到状态和每日签到接口。短期访问令牌由登录态刷新机制续期，
刷新失效后使用已保存的邮箱密码重新登录。站点开启 Turnstile 时，登录和签到需要插件浏览器方案可用；
账号启用两步验证时暂不支持自动登录。

## 星驰 API（xingchiapi.com）

星驰属于 Sub2API 定制站，邮箱登录和 L 站（linux.do）登录都能绑定。无需手填用户 ID，
也无需 new-api 的「系统访问令牌」；插件会在登录或刷新凭据后，从个人信息接口读取账号 ID。

**L 站登录推荐刷新令牌绑定**：

1. 在浏览器登录 `https://xingchiapi.com/dashboard`。
2. 按 F12 → Application（应用程序）→ Local Storage（本地存储）→ `https://xingchiapi.com`，复制 `refresh_token` 的值。
   也可在控制台执行 `localStorage.getItem('refresh_token')` 读取；不要把引号一起复制。
3. 复制后关闭这个站点的原登录标签页，避免网页自动刷新抢先消耗同一条一次性令牌。
4. 私聊机器人发送 `#中转添加刷新令牌 https://xingchiapi.com`，再按提示单独发送令牌。
   绑定时立即换发新凭据；原浏览器会话可能要求重新登录，以后不要重复使用已复制的旧值。

**邮箱账号**可以私聊发送 `#中转添加邮箱 https://xingchiapi.com`，再按提示发送 `邮箱 登录密码`。
插件优先刷新令牌，失效后可用保存的邮箱密码重新登录；登录开启人机验证时会使用浏览器过码。
L 站账号无需先绑定邮箱，也无需把 L 站账号密码提供给插件。

绑定成功后立即尝试签到，之后使用 `#中转签到 [序号]` 或已有的每日自动签到。
`#中转查询`、`#中转列表` 只查询，不发起领取。
星驰签到使用 `GET /api/v1/user/checkin` 读状态、`POST /api/v1/user/checkin` 领取，
奖励与余额按站点返回的美元金额显示；已签或关闭签到不领取，响应丢失只复核状态，不自动重发领取。
状态中的配置奖励不当作已领取金额，余额单独从个人信息读取。

上游 Sub2API 的默认配置为：access token 24 小时、refresh token 30 天；
每次刷新会作废旧 refresh token 并换发新值，新值从刷新时起重新计算有效期。
所以正常每日运行通常可以持续续期超过 30 天，而非绑定 30 天后必定失效。
**这些是上游默认值，星驰没有公开实际有效期配置，不能据此保证本站恰好为 30 天或永久有效。**
停用超过站点的刷新令牌有效期、改密、撤销会话、管理员策略调整等，都可能要求重新绑定。
刷新令牌只是随机凭据，本身不能解析出失效时间；登录响应的 `expires_in` 只描述 access token。
参考上游 `backend/internal/config/config.go` 的 `jwt.refresh_token_expire_days` 与
`backend/internal/service/auth_service.go` 的令牌轮换实现。

## apikey.casa

**推荐邮箱密码绑定**，插件会自动登录、保存并刷新凭据；刷新令牌失效后使用已保存的邮箱密码重新登录。
私聊机器人发送（把邮箱、密码替换成自己的实际值）：

```text
#中转添加邮箱 apikey.casa 邮箱 密码
```

直接发送 `#中转添加 https://apikey.casa` 即进入邮箱绑定，再按提示私聊发送 `邮箱 登录密码`（空格分隔）。邮箱就是登录账号，站点用户 ID 会在登录后自动获取，不需要填写。
`#中转添加 apikey.casa 邮箱 密码` 和原有 `#中转添加邮箱 apikey.casa` 入口同样可用。
绑定成功会立即尝试签到，之后可用 `#中转签到` 手动签到，或沿用已有每日自动签到。
同一站点用户 ID 会更新原绑定并保留自动签到开关，无需先删除现有 Auth token 账号。
若早期账号没有站点用户 ID，先用 `#中转列表` 找到序号，再 `#中转删除 序号` 后重新添加，避免重复。

兼容手动 Auth token：在浏览器登录 [apikey.casa](https://apikey.casa)，按 F12 → Network，
打开 `/api/v1/redeem/checkin` 请求，复制 Authorization 中 Bearer 后面的值，
私聊发送 `#中转添加 https://apikey.casa AuthToken值`（不带 Bearer 前缀）。
这种方式无法自动续期，过期后需更新 token 或改用邮箱绑定。API Key、Cookie、单独刷新令牌不接受。

邮箱登录当前支持免验证码的账号；若站点开启登录验证码或账号要求二次验证，插件会明确提示，
请先在网页完成登录，再按上述 Auth token 方式绑定。
旧版本误绑为 Sub2API 的账号需重新使用邮箱指令绑定，不能继续使用通用签到接口。

按北京时间每天可签到一次。奖励与余额按站点金额直接显示美元；余额读取个人信息接口，不把签到奖励当作余额。
今日已签到不再提交；奖励为 0 或状态查询失败时不领取。签到请求不自动重发，响应丢失只复查状态，
不能确认时显示“签到未确认”。余额查询失败时保留已有缓存，不把未知余额显示为零。
邮箱密码及轮换凭据保存在插件本地账号数据中。请只在自己的插件配置或私聊绑定时提供凭据，不要贴进公开文档或问题反馈。

## 薄荷公益站

站点签到接口本身就是转盘抽奖（`POST /api/checkin/spin`，无请求体），一次调用即完成签到与抽奖，
所以只显示一条记录，奖励与余额都按页面的「次」为单位展示。

它没有访问令牌，也不支持邮箱密码登录，登录入口只有 linux.do OAuth，因此绑定方式与其他站不同：

1. 在浏览器登录站点，按 F12 → Application → Cookies → `https://up.x666.me`，
   找到名为 **`auth_token`** 的那条，复制它的值（一长串 JWT，别带 `auth_token=` 前缀）；
2. 发送 `#中转添加cookie 站点地址 auth_token值`（也可只发地址，群里发地址后私聊补发这个值）。

`auth_token` 与登录会话同寿命，过期后签到会提示重新登录并重新贴一次。

## 配置

改 `data/config.yaml`，或装了锅巴在面板里改（保存即生效，保留注释）。分组如下：

| 段 | 常用项 |
| --- | --- |
| `schedule` | `cron` 定时时间、`jitterMinutes` 随机抖动、`accountDelay` 账号间隔、`concurrency` 并发 |
| `push` | `mode`（`group` 群合并转发 / `private` 私聊 / `off`）、`usersPerImage` 一张图几个人 |
| `browser` | `turnstileTimeoutSec` 过码超时、`maxConcurrentPages` 页面并发、`executablePath` 指定 Chrome |
| `request` | `timeout`、`retry`、`userAgent` |
| `bind` | `timeoutSec` 私聊补令牌的等待时长、`groupRecallSec` 群内撤回延迟 |
| `proxy` | `url` 与 `hosts`（只对指定站点走代理）、`useForBrowser`；出口 IP 被站点风控时也靠它换出口 |
| `security` | `allowHttp`、`allowedPrivateHosts` |

### 跳过指定站点

在`skip.hosts`中填写站点域名关键字，按包含关系匹配；默认空清单不跳过任何站点。

```yaml
skip:
  hosts:
    - example.com
```

命中的站点显示绿色“跳过签到”，不会提交签到或为查询启动浏览器验证，
但仍查询余额；查询失败时保留已有余额并标注“缓存”。
跳过不会改写真实签到日期和确认状态。

待签到数量与耗时估算排除跳过项，报告仍保留这些账号的余额记录。
例如14个账号中有3个跳过，进度显示11个待签到、另3个只查余额，报告仍有14条。

[跳过余额报告示例（模拟数据）](images/skip-balance.png)

## AgentRouter 代理 / 滑动验证问题

若 `agentrouter.org` 因代理出口或滑动验证导致签到失败，可将账号改绑到国内备用域名 `https://ps.air-outer.com`：发送 `#中转添加邮箱 https://ps.air-outer.com`，按提示私聊补充邮箱和 AgentRouter 站内密码。备用域名 `*.air-outer.com` 应直连，不要加入 `proxy.hosts`，也不需要为 AgentRouter 设置代理。

`proxy.hosts` 非空时只代理匹配的域名；若 `proxy.url` 已供其他站点使用，请保持域名白名单并确保不含 `air-outer.com`。注意：`proxy.hosts` 留空代表所有站点都走代理。

## 已知限制

- 一般站点若过不去滑动验证，可能是出口 IP 被判高风险；机房 IP 常被拦，通常要换合适出口。AgentRouter 请优先按上面的说明切换国内备用域名并直连。
- Turnstile 升级到人工挑战时仍需接管，插件会把截图发出来
- 未迁移的 AnyRouter 镜像等浏览器站余额可能使用缓存；anyrouter.top 使用访问令牌实时查询
- 一次性 refresh_token 轮换后立刻落盘，但若同时手动操作可能撞车，重绑即可
- 上游与本 fork 都不保证站点接口稳定，站点改版可能需要跟进

仅供学习交流，账号风险自负。

## 开源协议

[MIT](../LICENSE) © 2026 cchanlan

本仓库是 [Cat-bl/relay-checkin-plugin](https://github.com/Cat-bl/relay-checkin-plugin)
的 Fork，原插件版权归原作者所有，在此一并致谢。
