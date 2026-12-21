/** AI福利站协议与绑定回归：独立数据目录、全模拟请求，不登录真实账号。 */
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { installHost } from '../host/index.js'
import { DEFAULT_CONFIG } from '../models/config.js'
import { isApifuli, shouldScheduleAccount } from '../models/checkin-policy.js'
import { getEntry } from '../models/store.js'
import { normalizeBaseUrl, getAdapter, bindingRestrictionForSite, preferredBindingForHost } from '../models/adapters/index.js'
import { checkinAccount } from '../models/executor.js'
import { RelayCheckinCore, disposeBinds } from '../apps/checkin.js'

const base = 'https://apifuli.com'
const email = 'mock@example.invalid', password = 'FAKE_APIFULI_PASSWORD'
const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'relay-apifuli-'))
const cfg = structuredClone(DEFAULT_CONFIG)
cfg.security.allowedPrivateHosts = ['apifuli.com']
cfg.request.retry = 0
cfg.browser.enable = false
const logs = [], log = (...args) => logs.push(args.join(' '))
installHost({ dataDir, getConfig: () => cfg, renderTemplate: async () => false,
  logger: { info: log, warn: log, error: log }, defaultSelfId: () => 'qqbot-app-id' })
// 保持 QQBot OpenID 字符串，不转数字；仅模拟核心绑定，不声称真实 QQ 消息送达。
const e = { user_id: 'qqbot-user-openid', self_id: 'qqbot-app-id', isMaster: true, isGroup: false,
  bot: { adapter: { id: 'QQBot', name: 'QQBot' } } }
const core = new RelayCheckinCore({ e, reply: async text => log(text) })
const adapter = getAdapter('sub2api'), original = global.fetch, realNow = Date.now
const ok = data => Response.json({ code: 0, data })
const tokens = { access_token: 'fake-access', refresh_token: 'fake-refresh', expires_in: 86400 }
let signed = false, extra = {}, posts = 0, loginCount = 0, refreshCount = 0, settings = {}, userExtra = {}
let loginReply = () => ok({ ...tokens, user: { id: 42 } })
let claim = () => { signed = true; return ok({ checked_in: true, reward: 3.5 }) }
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
      assert.deepEqual(JSON.parse(opts.body), { refresh_token: tokens.refresh_token })
      return ok({ ...tokens, refresh_token: 'fake-next' })
    case 'GET /api/v1/auth/me': return ok({ id: 42, username: 'mock', balance: signed ? 13.5 : 10, ...userExtra })
    case 'GET /api/v1/redeem/checkin':
      return ok({ enabled: true, checked_in: signed, date: '2026-12-21', reward: 99,
        history: { items: signed ? [{ date: '2026-12-21', reward: 3.5 }] : [] }, ...extra })
    case 'POST /api/v1/redeem/checkin':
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
  for (const input of ['apifuli.com', base, `${base}/`, `${base}/checkin`, 'APIFULI.COM/checkin/']) assert.equal(normalizeBaseUrl(input), base)
  for (const input of [`${base}/dashboard`, `${base}/checkin?x=1`, `${base}.example/checkin`, 'http://apifuli.com/checkin', 'https://foo@apifuli.com/checkin']) assert.throws(() => normalizeBaseUrl(input))
  for (const host of ['evilapifuli.com', 'apifuli.com.example', 'www.apifuli.com']) assert.equal(isApifuli({ host }), false)
  assert.equal(preferredBindingForHost('apifuli.com'), 'email')
  for (const kind of ['token', 'cookie', 'refresh']) assert.match(bindingRestrictionForSite({ baseUrl: base }, kind), /邮箱密码/)
  pass('官网域名/签到页归一、安全边界和邮箱绑定入口')

  e.msg = `#中转添加 ${base}/checkin`
  await core.add()
  assert.match(logs.at(-1), /邮箱 登录密码/)
  e.msg = `${email} ${password}`
  await core.bindCredentials()
  const stored = getEntry(e).accounts[0]
  assert.equal(stored.siteUserId, 42)
  assert.equal(stored.baseUrl, base)
  assert.equal(stored.type, 'sub2api')
  assert.equal(stored.lastCheckinConfirmed, true)
  assert.equal(stored.lastBalance, '¥13.50')
  assert.equal(shouldScheduleAccount(stored), true)
  assert.equal(shouldScheduleAccount(stored, { siteOnly: true }), false)
  assert.equal(loginCount, 1)
  assert.equal(posts, 1)
  pass('QQBot OpenID 私聊邮箱绑定、自动取ID、首签、人民币余额与每日任务')

  stored.tokenExpiresAt = 1
  const already = await checkinAccount(stored)
  assert.equal(already.status, 'already')
  assert.equal(already.award, '今日 +¥3.50')
  assert.equal(posts, 1)
  assert.equal(refreshCount, 1)
  assert.equal(JSON.parse(fs.readFileSync(path.join(dataDir, 'accounts.json')))['u:qqbot-user-openid'].accounts[0].token, 'fake-next')
  pass('自动续期、一次性refresh轮换落盘、今日已签不重领')

  extra = { history: { items: [{ date: '2026-12-20', reward: 100 }] } }
  assert.equal((await adapter.getCheckinStatus(stored)).awardText, null)
  extra = { date: null, history: { items: [{ date: null, reward: 100 }] } }
  assert.equal((await adapter.getCheckinStatus(stored)).awardText, null)
  signed = false
  for (extra of [{ enabled: false }, { enabled: null }, { checked_in: 'false' }]) assert.equal((await checkinAccount(stored)).status, 'fail')
  extra = {}
  assert.equal(posts, 1)
  pass('不把预计奖励/旧历史当到账，状态异常或关闭签到时不领取')

  const fresh = await checkinAccount(stored)
  assert.equal(fresh.status, 'ok')
  assert.equal(fresh.award, '+¥3.50')
  assert.equal(posts, 2)
  signed = false
  claim = () => { signed = true; throw new Error(password) }
  const recovered = await checkinAccount(stored)
  assert.equal(recovered.status, 'ok')
  assert.equal(recovered.award, '+¥3.50')
  assert.equal(posts, 3)
  pass('正常领取、断线只读复核，不重发签到POST')

  signed = false
  claim = () => { signed = true; return Response.json({ code: 'ALREADY_CHECKED_IN', message: password }, { status: 409 }) }
  assert.equal((await checkinAccount(stored)).status, 'ok')
  assert.equal(posts, 4)
  signed = false
  for (const response of [
    () => ok({}), () => ok({ reward: null }), () => ok({ reward: -1 }),
    () => ok({ reward: 1, checked_in: false }),
    () => Response.json({ code: 500, message: password }, { status: 500 }),
    () => { throw new Error(password) }
  ]) {
    const before = posts
    claim = response
    const a = { ...stored, lastCheckinAt: null }
    assert.equal((await checkinAccount(a)).status, 'unknown')
    assert.equal(a.lastCheckinAt, null)
    assert.equal(posts, before + 1)
  }
  pass('重复领取冲突复核、缺字段/错误金额/服务异常不伪报成功且不重发')

  for (const status of [401, 403, 429]) {
    claim = () => Response.json({ code: 'FAILURE', message: password }, { status })
    const before = posts
    assert.equal((await checkinAccount(stored)).status, 'fail')
    assert.equal(posts, before + 1)
  }
  pass('登录失效、无权与限流错误安全提示')

  for (const [reward, text] of [[0, '+¥0.00'], [0.000001, '+¥0.000001']]) {
    signed = false
    claim = () => { signed = true; return ok({ checked_in: true, reward }) }
    assert.equal((await checkinAccount(stored)).award, text)
  }
  userExtra = { balance: null }
  assert.equal((await adapter.userInfo(stored)).balanceText, '-')
  userExtra = { id: 43 }
  assert.equal((await adapter.userInfo(stored)).ok, false)
  userExtra = {}
  pass('零奖励、小数精度、未知余额不冒充零和账号一致性')

  const loginBefore = loginCount
  for (const response of [
    () => Response.json({ code: 1, message: password }, { status: 401 }),
    () => ok({ requires_2fa: true, temp_token: password }),
    () => ok({ access_token: 'x', refresh_token: 'r', expires_in: 'Infinity' }),
    () => Response.json({ code: 1, message: password }, { status: 429 }),
    () => { throw new Error(password) }
  ]) {
    loginReply = response
    e.msg = `#中转添加邮箱 ${base} ${email} ${password}`
    await core.addEmail()
    assert.match(logs.at(-1), /添加失败/)
  }
  assert.equal(loginCount, loginBefore + 5)
  pass('登录失败/二次验证/错误凭据响应不回显密码、不退回浏览器重复登录')

  Date.now = () => realNow() + 11 * 60 * 1000
  const beforeCaptcha = loginCount
  for (const key of ['turnstile_enabled', 'tencent_captcha_enabled', 'aliyun_captcha_enabled']) {
    settings = { [key]: true }
    const a = { baseUrl: base, loginEmail: email, password }
    assert.equal((await adapter.login(a)).ok, false)
    Date.now = (() => { const next = Date.now() + 11 * 60 * 1000; return () => next })()
  }
  assert.equal(loginCount, beforeCaptcha)
  Date.now = realNow
  pass('开启任何额外验证码时安全中止，不盲发密码')

  const beforeGroup = loginCount
  for (const event of [
    { user_id: 10001, isGroup: true },
    { user_id: 'qqbot-user-openid', isGroup: true },
    { user_id: 'qqbot-channel-user', isGroup: true, guild_id: 'guild-openid', channel_id: 'channel-openid', isGuild: true }
  ]) {
    Object.assign(e, event)
    e.msg = `#中转添加 ${base} ${email} ${password}`
    await core.add()
    assert.match(logs.at(-1), /私聊/)
    assert.ok(!logs.at(-1).includes(email))
    e.msg = `#中转添加邮箱 ${base} ${email} ${password}`
    await core.addEmail()
    assert.match(logs.at(-1), /私聊/)
  }
  assert.equal(loginCount, beforeGroup)
  pass('普通QQ群、QQBot群/频道场景核心保护模拟：带密码群指令不登录')
  assert.deepEqual(unexpected, [])
  assert.ok(!logs.join('\n').includes(password))
  pass('所有请求只到指定官方接口，全部错误日志与回执无密码')
  console.log(`AI福利站 ${passed} 项专项模拟通过；未登录真实账号、未发送 QQ 消息。`)
} finally {
  disposeBinds()
  global.fetch = original
  Date.now = realNow
  fs.rmSync(dataDir, { recursive: true })
}
