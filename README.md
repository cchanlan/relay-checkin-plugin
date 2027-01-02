# 中转站签到插件

> **QQ 交流群：972915804**

给云崽添加中转站签到、每日定时签到和余额查询。每个人管理自己的账号，结果以图片显示，支持同一站点绑定多个账号。

基于 [Cat-bl/relay-checkin-plugin](https://github.com/Cat-bl/relay-checkin-plugin) 改造，独立维护，不自动同步上游。支持 TRSS-Yunzai（OneBot v11）和 [Yunzai NG](https://github.com/Yunzai-NG/yunzai-ng)。

## 和上游有什么不同

- **支持更多站点**：除 new-api、Veloera 等站点外，补充 bytejump、OpenMinds、羊驼中转站、AI福利站、OpenAstra、Sub2API、轻享AI、OmniAI、星驰 API、apikey.casa、薄荷公益站等站点的绑定和签到适配。
- **绑定方式更灵活**：按站点支持访问令牌、邮箱密码、刷新令牌或 Cookie；支持自动续期的站点会自动维护登录状态。
- **按各站规则签到**：适配 ChatflowsAI 午间签到、UltraRouter 每日签到，以及部分 NewAPI 站点的免费每日抽奖。
- **签到结果更明确**：区分已签到、跳过、余额缓存和结果未确认，领取结果不明时复查状态，避免直接重复领取。
- **人机验证有辅助处理**：支持浏览器验证和可选图形验证码识别，失败时给出原因；仍可能需要人工处理。
- **配置更方便**：提供锅巴面板配置，支持按账号开关定时、群推送和指定站点跳过签到；也适配 Yunzai NG。

各站点的绑定方法、环境准备和完整指令见 [使用说明](docs/usage.md)。

## 安装

在云崽或 Yunzai NG 根目录执行，三个源任选一个：

**GitCode**

```bash
git clone --depth=1 https://gitcode.com/ccxhan/relay-checkin-plugin ./plugins/relay-checkin-plugin
```

**Gitee**

```bash
git clone --depth=1 https://gitee.com/longhengmu/relay-checkin-plugin ./plugins/relay-checkin-plugin
```

**GitHub**

```bash
git clone --depth=1 https://github.com/cchanlan/relay-checkin-plugin ./plugins/relay-checkin-plugin
```

TRSS-Yunzai 使用宿主已有依赖，安装后按原有托管方式重启云崽。

Yunzai NG 还需安装插件依赖，再重启宿主。Linux / macOS 在根目录执行：

```bash
PUPPETEER_SKIP_DOWNLOAD=1 npm install --prefix ./plugins/relay-checkin-plugin
```

Windows PowerShell 的安装命令见 [NG 安装说明](docs/usage.md#装在-yunzai-ng-上)。NG 出图需要渲染器插件；遇到人机验证的站点还需准备 Chrome / Edge，Linux 按 [验证环境说明](docs/usage.md#人机验证turnstile的运行环境) 安装所需组件。

## 开始使用

1. 私聊机器人发送 `#中转添加 站点地址`，按提示补充凭据。邮箱账号可用 `#中转添加邮箱 站点地址`；不同站点请先看 [绑定说明](docs/usage.md#指令)。
2. 添加成功后会尝试签到一次，发送 `#中转列表` 查看账号、余额和定时状态。
3. 发送 `#中转定时 开` 开启自己的定时签到，或用 `#中转签到` 手动签到。

轻享AI 可直接私聊发送 `#中转添加 https://gogo.aiqingxiang.xyz/check-in`，按提示发送邮箱和登录密码，详见[轻享AI 绑定说明](docs/usage.md#轻享ai)。

OpenMinds 可私聊发送 `#中转添加 https://openminds.one`，按提示补发邮箱和登录密码；每日领取按站点规则补满美元额度，不累积，详见[OpenMinds 绑定说明](docs/usage.md#openminds)。

bytejump（ai.ajaxws.xyz）可私聊发送 `#中转添加邮箱 https://ai.ajaxws.xyz`，按提示补发邮箱和登录密码；支持自动续期和每日签到，详见[bytejump 绑定说明](docs/usage.md#bytejumpaiajaxwsxyz)。

羊驼中转站（a.yt8.top）可私聊发送 `#中转添加 https://a.yt8.top`，按提示补发邮箱和登录密码；支持自动续期和每日签到，详见[羊驼中转站绑定说明](docs/usage.md#羊驼中转站ayt8top)。

AI福利站可私聊发送 `#中转添加 https://apifuli.com`，按提示补发邮箱和登录密码；支持自动续期，签到奖励与余额按网页人民币单位显示，详见[AI福利站绑定说明](docs/usage.md#ai福利站)。

OpenAstra 可私聊发送 `#中转添加 https://www.openastra.cloud/profile`，按提示补发邮箱和密码，详见[OpenAstra 绑定说明](docs/usage.md#openastra)。

AnyRouter 官方站使用专用访问令牌；apikey.casa 推荐邮箱密码；星驰的 L 站账号可用刷新令牌。不要把模型调用 API Key 当作通用登录凭据。

## 常用指令

| 指令 | 用途 |
| --- | --- |
| `#中转帮助` | 查看帮助 |
| `#中转添加 站点地址` | 按提示绑定账号 |
| `#中转添加邮箱 站点地址` | 按提示绑定支持邮箱登录的站点 |
| `#中转签到 [序号]` | 签到全部或指定账号 |
| `#中转查询` / `#中转列表` | 查询余额 / 查看账号与定时状态 |
| `#中转定时 开/关 [序号]` | 开关本人全部或指定账号的定时签到 |
| `#中转删除 序号` | 删除自己的账号绑定 |
| `#中转开启群推送` / `#中转关闭群推送` | 群管理设置本群的签到结果推送 |

以上 `#中转xxx` 也支持 `#中转站xxx`。完整绑定方式和配置项见 [使用说明](docs/usage.md)。

## 更新

机器人主人发送 `#中转插件更新`，或在云崽根目录执行：

```bash
git -C ./plugins/relay-checkin-plugin pull --ff-only
```

手动更新后按原有托管方式重启宿主。

## 配置与注意事项

- 配置文件为 `data/config.yaml`，也可通过锅巴面板修改；定时、推送、代理和跳过站点见 [配置说明](docs/usage.md#配置)。
- 邮箱密码、令牌和 Cookie 请私聊提供，不要发到群聊、公开问题反馈或日志截图中。凭据保存在插件本地账号数据中，备份时一并保护。
- AgentRouter 遇到代理或滑动验证问题，可按 [备用域名说明](docs/usage.md#agentrouter-代理--滑动验证问题) 重新绑定国内域名并直连。
- 站点接口、人机验证或登录规则变化可能导致失败；缓存余额和“未确认”不代表实时到账，具体限制见 [已知限制](docs/usage.md#已知限制)。

## 开源协议

[MIT](LICENSE) © 2026 cchanlan。感谢原作者 [Cat-bl](https://github.com/Cat-bl/relay-checkin-plugin)，原插件版权归原作者所有。
