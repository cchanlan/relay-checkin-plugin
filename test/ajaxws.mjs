/** bytejump 邮箱登录和个人页签到专项：仅模拟，独立临时账号库，不发送真实消息。 */
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { installHost } from '../host/index.js'
import { DEFAULT_CONFIG } from '../models/config.js'
import { isAjaxws } from '../models/checkin-policy.js'
import { getEntry } from '../models/store.js'
import { getAdapter, bindingRestrictionForSite, preferredBindingForHost } from '../models/adapters/index.js'
import { checkinAccount } from '../models/executor.js'
import { RelayCheckinCore, disposeBinds } from '../apps/checkin.js'
import { parseAjaxwsCheckinStatus } from '../models/adapters/sub2api.js'

const base = 'https://ai.ajaxws.xyz'
const email = 'mock@example.invalid', password = 'FAKE_AJAXWS_PASSWORD', secret = 'FAKE_AJAXWS_SECRET'
const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'relay-ajaxws-'))
const cfg = structuredClone(DEFAULT_CONFIG)
cfg.security.allowedPrivateHosts = ['ai.ajaxws.xyz']
cfg.request.retry = 0
cfg.browser.enable = false
cfg.bind.groupRecallSec = 0
cfg.proxy = { url: '', hosts: [], useForBrowser: false }
const logs = [], log = (...a) => logs.push(a.join(' '))
installHost({ dataDir, getConfig: () => cfg, renderTemplate: async () => false,
  logger: { info: log, warn: log, error: log }, defaultSelfId: () => 'qqbot-app-id' })
const e = { user_id: 'qqbot-openid-ajaxws', self_id: 'qqbot-app-id', isMaster: true, isGroup: false,
  bot: { adapter: { id: 'QQBot', name: 'QQBot' } } }
const core = new RelayCheckinCore({ e, reply: async text => log(text) })
const adapter = getAdapter('sub2api')
const originalFetch = global.fetch, realNow = Date.now
const ok = data => Response.json({ code: 0, message: 'success', data })
const tokens = () => ({ access_token: 'fake-access', refresh_token: 'rt_fake-next', expires_in: 86400,
  user: { id: 88, username: 'mock-bytejump' } })
let signed = false, enabled = true, stateExtra = {}, claim = null, posts = 0, logins = 0, refreshes = 0
let loginReply = () => ok(tokens()), meExtra = {}, stateCode = 200
let settings = { registration_enabled: true, turnstile_enabled: false, site_name: 'bytejump' }
const unexpected = [], routes = []
global.fetch = async (url, opts = {}) => {
  const u = new URL(url), route = `${opts.method || 'GET'} ${u.pathname}`
  assert.equal(u.origin, base)
  routes.push(route)
  switch (route) {
    case 'GET /api/v1/settings/public': return ok(settings)
    case 'POST /api/v1/auth/login':
      logins++; assert.deepEqual(JSON.parse(opts.body), { email, password }); return loginReply()
    case 'POST /api/v1/auth/refresh':
      refreshes++; assert.deepEqual(JSON.parse(opts.body), { refresh_token: 'rt_fake-next' }); return ok(tokens())
    case 'GET /api/v1/auth/me':
      return ok({ id: 88, username: 'mock-bytejump', balance: signed ? 12.84 : 12.34, ...meExtra })
    case 'GET /api/v1/user/checkin':
      if (stateCode !== 200) return Response.json({ code: stateCode, message: secret }, { status: stateCode })
      return ok({ enabled, reward: 0.5, checked_in_today: signed,
        last_checkin_date: signed ? '2027-01-02' : null, total_checkins: signed ? 1 : 0,
        today: '2027-01-02', ...stateExtra })
    case 'POST /api/v1/user/checkin':
      posts++; assert.equal(opts.body, null); assert.equal(opts.headers.Authorization, 'Bearer fake-access')
      if (claim) return claim()
      signed = true; return ok({ reward: 0.5, checkin_date: '2027-01-02' })
    default: unexpected.push(route); throw new Error('意外路由 ' + route)
  }
}
let passed = 0
const pass = name => { passed++; console.log(`PASS ${name}`) }
try {
  for (const host of ['ai.ajaxws.xyz', 'AI.AJAXWS.XYZ', 'ai.ajaxws.xyz.']) assert.equal(isAjaxws({ host }), true)
  for (const host of ['ajaxws.xyz', 'other.ai.ajaxws.xyz', 'ai.ajaxws.xyz.evil', 'fake-ai.ajaxws.xyz']) assert.equal(isAjaxws({ host }), false)
  assert.equal(isAjaxws({ baseUrl: base }), true)
  assert.equal(preferredBindingForHost('ai.ajaxws.xyz'), 'email')
  for (const kind of ['token', 'cookie']) assert.match(bindingRestrictionForSite({ baseUrl: base }, kind), /邮箱密码/)
  for (const kind of ['email', 'refresh']) assert.equal(bindingRestrictionForSite({ baseUrl: base }, kind), null)
  pass('精确域名匹配、邮箱默认入口与凭据类型保护')

  e.msg = `#中转添加 ${base}`
  await core.add()
  assert.match(logs.at(-1), /邮箱 登录密码/)
  assert.doesNotMatch(logs.at(-1), /AgentRouter/)
  e.msg = `${email} ${password}`
  await core.bindCredentials()
  const stored = getEntry(e).accounts[0]
  assert.equal(stored.type, 'sub2api'); assert.equal(stored.authMode, 'email')
  assert.equal(stored.siteUserId, 88); assert.equal(stored.lastCheckinConfirmed, true)
  assert.equal(stored.lastBalance, '$12.84'); assert.equal(posts, 1); assert.equal(logins, 1)
  const disk = JSON.parse(fs.readFileSync(path.join(dataDir, 'accounts.json'), 'utf8'))
  assert.ok(JSON.stringify(disk).includes('qqbot-openid-ajaxws'))
  assert.ok(JSON.stringify(disk).includes('rt_fake-next'))
  pass('QQBot OpenID 私聊分步绑定、首次签到与凭据持久化')

  const already = await checkinAccount(stored)
  assert.equal(already.status, 'already'); assert.equal(posts, 1)
  assert.doesNotMatch(already.award, /0\.50/)
  pass('今日已签不重复提交，不用状态中的配置奖励伪造到账金额')

  signed = false
  const status = await adapter.getCheckinStatus(stored)
  assert.equal(status.checked, false); assert.equal(status.shape.kind, 'ajaxws'); assert.equal(status.awardText, null)
  enabled = false
  const closed = await adapter.checkin(stored)
  assert.equal(closed.ok, false); assert.match(closed.msg, /关闭/); assert.equal(posts, 1)
  enabled = true
  pass('专用 GET 状态接口、未签不报奖励、关闭签到不提交')

  for (const extra of [{ checked_in_today: 'false' }, { enabled: null }, { reward: null }, { reward: -1 }, { reward: 'bad' }]) {
    stateExtra = extra
    assert.equal((await adapter.checkin(stored)).ok, false)
  }
  assert.equal(posts, 1); stateExtra = {}
  for (const state of [404, 500]) {
    stateCode = state
    const r = await adapter.getCheckinStatus(stored)
    assert.equal(r.supported, true); assert.equal(r.ok, false); assert.ok(!r.msg.includes(secret))
  }
  stateCode = 200
  assert.equal(parseAjaxwsCheckinStatus({ status: 200, json: { code: 1, data: {} } }).ok, false)
  pass('异常字段、业务失败与 404/500 不误判为无需签到')

  const fresh = await checkinAccount({ ...stored, lastCheckinAt: null })
  assert.equal(fresh.status, 'ok'); assert.equal(fresh.award, '+$0.50'); assert.equal(posts, 2)
  pass('实际 POST 返回 reward 计入美元奖励，余额独立更新')

  signed = false
  claim = () => { signed = true; throw new Error(secret) }
  const lost = await checkinAccount({ ...stored, lastCheckinAt: null })
  assert.equal(lost.status, 'ok'); assert.equal(posts, 3)
  assert.doesNotMatch(lost.award, /0\.50/)
  pass('提交后断线只读复核成功，不重复 POST、不猜奖励金额')

  signed = false
  claim = () => { signed = true; return Response.json({ code: 409, message: secret }, { status: 409 }) }
  const conflict = await adapter.checkin(stored)
  assert.equal(conflict.ok, true); assert.equal(conflict.already, true); assert.equal(posts, 4)
  signed = false
  claim = () => Response.json({ code: 409, message: secret }, { status: 409 })
  assert.equal((await adapter.checkin(stored)).ok, false)
  pass('409 只有复查确认为已签才算成功')

  for (const reply of [() => ok({}), () => Response.json({ code: 500, message: secret }, { status: 500 })]) {
    claim = reply
    const before = posts
    const r = await checkinAccount({ ...stored, lastCheckinAt: null })
    assert.equal(r.status, 'unknown'); assert.equal(r.award, ''); assert.equal(posts, before + 1)
  }
  pass('空响应和 500 仅提交一次，仍未签时显示未确认')

  for (const code of [401, 403, 429]) {
    claim = () => Response.json({ code, message: secret }, { status: code })
    const r = await adapter.checkin(stored)
    assert.equal(r.ok, false); assert.ok(!r.msg.includes(secret))
  }
  pass('登录失效、权限和频控错误不泄露上游敏感消息')

  claim = null; stored.tokenExpiresAt = 1
  const beforeRenew = refreshes
  assert.equal((await adapter.userInfo(stored)).ok, true)
  assert.equal(refreshes, beforeRenew + 1)
  assert.ok(stored.tokenExpiresAt > realNow())
  meExtra = { id: 99 }
  assert.equal((await adapter.userInfo(stored)).ok, false); meExtra = {}
  pass('刷新令牌续期及账号身份不一致保护')

  for (const data of [
    { requires_2fa: true, temp_token: secret },
    { access_token: secret },
    { ...tokens(), expires_in: 0 }
  ]) {
    loginReply = () => ok(data)
    const r = await adapter.login({ baseUrl: base, loginEmail: email, password })
    assert.equal(r.ok, false); assert.ok(!r.msg.includes(secret))
  }
  loginReply = () => Response.json({ code: 401, message: secret }, { status: 401 })
  assert.equal((await adapter.login({ baseUrl: base, loginEmail: email, password })).ok, false)
  loginReply = () => ok(tokens())
  pass('邮箱登录二次验证、凭据残缺和密码错误均安全失败')

  for (const flag of ['turnstile_enabled', 'tencent_captcha_enabled', 'aliyun_captcha_enabled']) {
    settings = { ...settings, turnstile_enabled: false, tencent_captcha_enabled: false, aliyun_captcha_enabled: false, [flag]: true }
    Date.now = () => realNow() + (passed + ['turnstile_enabled', 'tencent_captcha_enabled', 'aliyun_captcha_enabled'].indexOf(flag) + 1) * 11 * 60 * 1000
    const before = logins
    const r = await adapter.login({ baseUrl: base, loginEmail: email, password })
    assert.equal(r.ok, false); assert.equal(logins, before); assert.match(r.msg, /额外验证/)
  }
  Date.now = realNow
  pass('三类登录验证码开启时不裸发邮箱密码（未实测过码）')

  for (const qqbot of [false, true]) {
    e.bot = qqbot ? { adapter: { id: 'QQBot', name: 'QQBot' } } : { adapter: { id: 'OneBotv11' } }
    e.isGroup = true
    const before = logins
    e.msg = `#中转添加邮箱 ${base} ${email} ${password}`; await core.addEmail()
    assert.match(logs.at(-1), /私聊/)
    e.msg = `#中转添加 ${base} ${email} ${password}`; await core.add()
    assert.match(logs.at(-1), /邮箱密码/)
    assert.equal(logins, before)
  }
  pass('普通 QQ 与 QQBot 群聊拒绝处理明文密码，使用同一绑定保护')

  assert.deepEqual(unexpected, [])
  assert.equal(routes.some(r => /check-in|checkin\/status|checkin\/attempt/.test(r)), false)
  assert.ok(!logs.join('\n').includes(password)); assert.ok(!logs.join('\n').includes(secret))
  console.log(`PASS bytejump ${passed} 项专项模拟；未登录真实账号、未发送 QQ 消息。`)
} finally {
  disposeBinds(); global.fetch = originalFetch; Date.now = realNow
  fs.rmSync(dataDir, { recursive: true })
}
