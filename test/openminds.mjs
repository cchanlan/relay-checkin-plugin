/** OpenMinds 独立每日补额协议；全模拟、临时数据目录，不登录真实账号或发送 QQ。 */
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { installHost } from '../host/index.js'
import { DEFAULT_CONFIG } from '../models/config.js'
import { isOpenMinds, shouldScheduleAccount } from '../models/checkin-policy.js'
import { getEntry } from '../models/store.js'
import { normalizeBaseUrl, getAdapter, bindingRestrictionForSite, preferredBindingForHost } from '../models/adapters/index.js'
import { checkinAccount } from '../models/executor.js'
import { RelayCheckinCore, disposeBinds } from '../apps/checkin.js'

const base = 'https://openminds.one', email = 'mock@example.invalid', password = 'FAKE_OPENMINDS_PASSWORD'
const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'relay-openminds-'))
const cfg = structuredClone(DEFAULT_CONFIG)
cfg.security.allowedPrivateHosts = ['openminds.one']
cfg.request.retry = 0
cfg.browser.enable = false
const logs = [], log = (...args) => logs.push(args.join(' '))
installHost({ dataDir, getConfig: () => cfg, renderTemplate: async () => false,
  logger: { info: log, warn: log, error: log }, defaultSelfId: () => 'qqbot-app-id' })
const e = { user_id: 'qqbot-user-openid', self_id: 'qqbot-app-id', isMaster: true, isGroup: false,
  bot: { adapter: { id: 'QQBot', name: 'QQBot' } } }
const core = new RelayCheckinCore({ e, reply: async text => log(text) })
const adapter = getAdapter('sub2api'), original = global.fetch, realNow = Date.now
const ok = data => Response.json({ code: 0, data })
const tokens = { access_token: 'fake-access', refresh_token: 'fake-refresh', expires_in: 86400 }
let signed = false, extra = {}, posts = 0, loginCount = 0, refreshCount = 0, settings = {}, userExtra = {}
let statusCode = 200
let loginReply = () => ok({ ...tokens, user: { id: 42 } })
let claim = () => { signed = true; return Response.json({ amount: 3.5 }) }
const unexpected = []
global.fetch = async (url, opts) => {
  const route = `${opts.method} ${new URL(url).pathname}`
  if (new URL(url).origin !== base) unexpected.push(url)
  switch (route) {
    case 'GET /api/v1/settings/public': return ok({ registration_enabled: true, turnstile_enabled: false, ...settings })
    case 'POST /api/v1/auth/login':
      loginCount++
      assert.deepEqual(JSON.parse(opts.body), { email, password })
      return loginReply()
    case 'POST /api/v1/auth/refresh':
      refreshCount++
      return ok({ ...tokens, refresh_token: 'fake-next' })
    case 'GET /api/v1/auth/me': return ok({ id: 42, username: 'mock', balance: signed ? 200 : 196.5, ...userExtra })
    case 'GET /claim/api/status':
      return Response.json({ enabled: true, claimed_today: signed, claimed_amount: signed ? 3.5 : 0,
        available: signed ? 0 : 3.5, balance: signed ? 200 : 196.5, target_usd: 200,
        rewards: { count: 2, usd: 100 }, ...extra }, { status: statusCode })
    case 'POST /claim/api/daily':
      posts++
      assert.ok(opts.body == null)
      assert.equal(opts.headers.Authorization, `Bearer ${tokens.access_token}`)
      return claim()
    default: unexpected.push(route); throw new Error('意外请求')
  }
}
let passed = 0
const pass = name => { passed++; console.log(`PASS ${name}`) }
try {
  for (const input of ['openminds.one', base, `${base}/`, `${base}/claim`, `${base}/claim/`, 'OPENMINDS.ONE/claim/']) assert.equal(normalizeBaseUrl(input), base)
  for (const input of [`${base}/dashboard`, `${base}/claim?token=secret`, `${base}.example/claim`, 'http://openminds.one/claim', 'https://foo@openminds.one/claim']) assert.throws(() => normalizeBaseUrl(input))
  for (const host of ['evilopenminds.one', 'openminds.one.example', 'www.openminds.one']) assert.equal(isOpenMinds({ host }), false)
  assert.equal(preferredBindingForHost('openminds.one'), 'email')
  for (const kind of ['token', 'cookie', 'refresh']) assert.match(bindingRestrictionForSite({ baseUrl: base }, kind), /邮箱密码/)
  pass('官网精确匹配、完整领取页与地址安全边界、错误凭据入口限制')

  e.msg = `#中转添加 ${base}/claim/`
  await core.add()
  assert.match(logs.at(-1), /邮箱 登录密码/)
  e.msg = `${email} ${password}`
  await core.bindCredentials()
  const stored = getEntry(e).accounts[0]
  assert.equal(stored.siteUserId, 42)
  assert.equal(stored.baseUrl, base)
  assert.equal(stored.type, 'sub2api')
  assert.equal(stored.lastCheckinConfirmed, true)
  assert.equal(stored.lastBalance, '$200.00')
  assert.equal(shouldScheduleAccount(stored), true)
  assert.equal(shouldScheduleAccount(stored, { siteOnly: true }), false)
  assert.equal(loginCount, 1)
  assert.equal(posts, 1)
  const disk = JSON.parse(fs.readFileSync(path.join(dataDir, 'accounts.json'), 'utf8'))
  assert.ok(JSON.stringify(disk).includes('qqbot-user-openid'))
  assert.ok(JSON.stringify(disk).includes('fake-refresh'))
  pass('QQBot OpenID 私聊分步绑定持久化、自动首领、每日调度（核心模拟）')

  stored.tokenExpiresAt = 0
  assert.equal((await adapter.userInfo(stored)).ok, true)
  assert.equal(refreshCount, 1)
  assert.equal(stored.token, 'fake-next')
  assert.ok(fs.readFileSync(path.join(dataDir, 'accounts.json'), 'utf8').includes('fake-next'))
  assert.equal(loginCount, 1)
  pass('到期优先刷新且轮换凭据立即落盘，不重复邮箱登录')
  statusCode = 401
  assert.equal((await adapter.getCheckinStatus(stored)).ok, false)
  assert.equal(refreshCount, 2)
  assert.equal(loginCount, 1)
  assert.equal(posts, 1)
  statusCode = 200
  pass('状态接口401仅续期重读一次，不泄露错误也不领取')

  const again = await checkinAccount(stored)
  assert.equal(again.status, 'already')
  assert.equal(again.award, '今日 +$3.50')
  assert.equal(posts, 1)
  signed = false
  assert.equal((await adapter.getCheckinStatus(stored)).awardText, null)
  assert.equal((await adapter.getCheckinStatus(stored)).available, 3.5)
  pass('已领只读、实际到账金额与目标200美元/预计可领/邀请奖励严格区分')

  for (extra of [{ enabled: false }, { enabled: null }, { claimed_today: 'false' }, { available: null }, { balance: null }, { available: -1 }, { claimed_today: true, claimed_amount: null }]) {
    assert.equal((await checkinAccount(stored)).status, 'fail')
  }
  extra = {}
  assert.equal(posts, 1)
  pass('暂停领取、状态缺失或错误类型/金额时不领取')

  extra = { available: 0, balance: 205 }
  const full = await checkinAccount(stored)
  assert.equal(full.status, 'already')
  assert.equal(full.statusText, '余额已满')
  assert.equal(posts, 1)
  extra = {}
  const fresh = await checkinAccount(stored)
  assert.equal(fresh.status, 'ok')
  assert.equal(fresh.award, '+$3.50')
  assert.equal(posts, 2)
  pass('余额已满无需领取；有可领金额时只领每日额度，不动邀请奖励')

  signed = false
  claim = () => { signed = true; throw new Error(password) }
  const recovered = await checkinAccount(stored)
  assert.equal(recovered.status, 'ok')
  assert.equal(recovered.award, '+$3.50')
  assert.equal(posts, 3)
  signed = false
  claim = () => { signed = true; return Response.json({ error: password }, { status: 409 }) }
  assert.equal((await checkinAccount(stored)).status, 'ok')
  assert.equal(posts, 4)
  pass('领取断线或冲突只读复核成功，不重发领取POST')

  signed = false
  for (const response of [
    () => Response.json({}), () => Response.json({ amount: null }), () => Response.json({ amount: -1 }),
    () => Response.json({ amount: 1, error: password }),
    () => Response.json({ error: password }, { status: 500 }), () => { throw new Error(password) }
  ]) {
    const before = posts
    claim = response
    const a = { ...stored, lastCheckinAt: null }
    assert.equal((await checkinAccount(a)).status, 'unknown')
    assert.equal(a.lastCheckinAt, null)
    assert.equal(posts, before + 1)
  }
  pass('响应不明不伪报成功、不标记已领、不重复POST且不泄露站点任意错误')

  for (const status of [401, 403, 429]) {
    claim = () => Response.json({ error: password }, { status })
    const before = posts
    assert.equal((await checkinAccount(stored)).status, 'fail')
    assert.equal(posts, before + 1)
  }
  pass('登录失效、无权限和限流安全提示，不续期重发领取请求')

  userExtra = { id: 43 }
  assert.equal((await adapter.userInfo(stored)).ok, false)
  userExtra = {}
  const loginBefore = loginCount
  for (const response of [
    () => Response.json({ code: 1, message: password }, { status: 401 }),
    () => ok({ requires_2fa: true, temp_token: password }),
    () => ok({ access_token: 'x', refresh_token: 'r', expires_in: 'Infinity' }),
    () => Response.json({ code: 1, message: password }, { status: 429 }), () => { throw new Error(password) }
  ]) {
    loginReply = response
    e.msg = `#中转添加邮箱 ${base} ${email} ${password}`
    await core.addEmail()
    assert.match(logs.at(-1), /添加失败/)
  }
  assert.equal(loginCount, loginBefore + 5)
  pass('账号一致性、登录错误/二次验证/缺失凭据，不重复提交密码也不回显')

  Date.now = () => realNow() + 11 * 60 * 1000
  settings = { turnstile_enabled: true, login_agreement_enabled: true }
  const beforeCaptcha = loginCount
  const captcha = await adapter.login({ baseUrl: base, loginEmail: email, password })
  assert.equal(captcha.ok, false)
  assert.match(captcha.msg, /人机验证/)
  assert.equal(loginCount, beforeCaptcha)
  Date.now = realNow
  pass('人机验证站点走既有浏览器登录；浏览器关闭时不盲发密码（非真实过码验证）')

  const beforeGroup = loginCount
  for (const event of [
    { user_id: 10001, isGroup: true }, { user_id: 'qqbot-user-openid', isGroup: true },
    { user_id: 'qqbot-channel-user', isGroup: true, guild_id: 'guild-openid', channel_id: 'channel-openid', isGuild: true }
  ]) {
    Object.assign(e, event)
    e.msg = `#中转添加 ${base} ${email} ${password}`
    await core.add()
    assert.match(logs.at(-1), /私聊/)
    e.msg = `#中转添加邮箱 ${base} ${email} ${password}`
    await core.addEmail()
    assert.match(logs.at(-1), /私聊/)
  }
  assert.equal(loginCount, beforeGroup)
  pass('普通QQ群、QQBot群/频道凭据保护模拟，不触发登录')
  assert.deepEqual(unexpected, [])
  assert.ok(!logs.join('\n').includes(password))
  pass('所有请求只到官网指定接口，日志及回执不含密码')
  console.log(`OpenMinds ${passed} 项专项模拟通过；未登录真实账号、未发送 QQ 消息。`)
} finally {
  disposeBinds()
  global.fetch = original
  Date.now = realNow
  fs.rmSync(dataDir, { recursive: true })
}
