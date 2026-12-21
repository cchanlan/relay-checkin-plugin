/** 羊驼中转站（a.yt8.top）邮箱登录与日历签到协议；全模拟、临时数据目录，不登录真实账号或发送 QQ。 */
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { installHost } from '../host/index.js'
import { DEFAULT_CONFIG } from '../models/config.js'
import { isYt8 } from '../models/checkin-policy.js'
import { getEntry } from '../models/store.js'
import { normalizeBaseUrl, getAdapter, bindingRestrictionForSite, preferredBindingForHost } from '../models/adapters/index.js'
import { checkinAccount } from '../models/executor.js'
import { RelayCheckinCore, disposeBinds } from '../apps/checkin.js'

const base = 'https://a.yt8.top'
const email = 'mock@example.invalid'
const password = 'FAKE_YT8_PASSWORD'
const secret = 'FAKE_YT8_SECRET_MUST_NOT_ECHO'
const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'relay-yt8-'))
const cfg = structuredClone(DEFAULT_CONFIG)
cfg.security.allowedPrivateHosts = ['a.yt8.top']
cfg.request.retry = 0
cfg.browser.enable = false
cfg.bind.groupRecallSec = 0
const logs = [], log = (...args) => logs.push(args.join(' '))
installHost({ dataDir, getConfig: () => cfg, renderTemplate: async () => false,
  logger: { info: log, warn: log, error: log }, defaultSelfId: () => 'qqbot-app-id' })

const e = { user_id: 'qqbot-user-yt8', self_id: 'qqbot-app-id', isMaster: true, isGroup: false,
  bot: { adapter: { id: 'QQBot', name: 'QQBot' } } }
const core = new RelayCheckinCore({ e, reply: async text => log(text) })
const adapter = getAdapter('sub2api')
const { parseYt8CheckinStatus } = await import('../models/adapters/sub2api.js')
const originalFetch = global.fetch
const realNow = Date.now
const ok = data => Response.json({ code: 0, message: 'success', data })
const tokens = extra => ({ access_token: 'fake-access', refresh_token: 'rt_fake-yt8', expires_in: 86400, ...extra })
const state = extra => ({
  checked_in_today: false,
  balance: 12.34,
  today_reward: 0.5,
  next_cycle_day: 2,
  current_streak: 1,
  total_days: 3,
  today: '2026-12-21',
  month_dates: [],
  enabled: true,
  ...extra
})
let signed = false
let settings = { registration_enabled: true, turnstile_enabled: false, site_name: '羊驼中转站' }
let claim = null
let loginReply = () => ok(tokens({ user: { id: 88, username: 'fake-user' } }))
let refreshReply = () => ok(tokens({ refresh_token: 'rt_fake-next', user: { id: 88, username: 'fake-user' } }))
let userExtra = {}
let statusExtra = {}
let loginCount = 0, refreshCount = 0, posts = 0
const unexpected = []
const routeLog = []

global.fetch = async (url, opts = {}) => {
  const parsed = new URL(url)
  const route = `${opts.method || 'GET'} ${parsed.pathname}`
  routeLog.push(route)
  if (parsed.origin !== base) unexpected.push(String(url))
  switch (route) {
    case 'GET /api/v1/settings/public': return ok(settings)
    case 'POST /api/v1/auth/login':
      loginCount++
      assert.deepEqual(JSON.parse(opts.body), { email, password })
      return loginReply()
    case 'POST /api/v1/auth/refresh':
      refreshCount++
      assert.deepEqual(JSON.parse(opts.body), { refresh_token: 'rt_fake-yt8' })
      return refreshReply()
    case 'GET /api/v1/auth/me':
      return ok({ id: 88, username: 'fake-user', balance: signed ? 12.84 : 12.34, total_recharged: 5, ...userExtra })
    case 'GET /api/v1/user/checkin/status':
      return ok(state({ checked_in_today: signed, balance: signed ? 12.84 : 12.34, ...statusExtra }))
    case 'POST /api/v1/user/checkin':
      posts++
      assert.equal(opts.body, null, '领取不带请求体')
      assert.equal(opts.headers.Authorization, 'Bearer fake-access')
      if (claim) return claim()
      signed = true
      return ok({ reward: 0.5, balance: 12.84 })
    default:
      unexpected.push(route)
      throw new Error('意外请求: ' + route)
  }
}

let passed = 0
const pass = name => { passed++; console.log(`PASS ${name}`) }
try {
  for (const input of ['a.yt8.top', base, `${base}/`, `${base}/checkin`, `${base}/checkin/`, 'A.YT8.TOP/checkin/']) {
    assert.equal(normalizeBaseUrl(input), base)
  }
  for (const input of [`${base}/dashboard`, `${base}/checkin?x=1`, `${base}.example/checkin`, 'http://a.yt8.top/checkin', 'https://foo@a.yt8.top/checkin']) {
    assert.throws(() => normalizeBaseUrl(input))
  }
  for (const host of ['a.yt8.top', 'a.yt8.top.', 'A.YT8.TOP']) assert.equal(isYt8({ host }), true)
  for (const host of ['evil-a.yt8.top', 'www.a.yt8.top', 'a.yt8.top.example']) assert.equal(isYt8({ host }), false)
  assert.equal(preferredBindingForHost('a.yt8.top'), 'email')
  for (const kind of ['token', 'cookie']) assert.match(bindingRestrictionForSite({ baseUrl: base }, kind), /邮箱密码/)
  assert.equal(bindingRestrictionForSite({ baseUrl: base }, 'email'), null)
  assert.equal(bindingRestrictionForSite({ baseUrl: base }, 'refresh'), null)
  pass('域名精确匹配、签到页归一、邮箱默认入口与刷新令牌保留')

  e.msg = `#中转添加 ${base}/checkin/`
  await core.add()
  assert.match(logs.at(-1), /邮箱 登录密码/)
  assert.doesNotMatch(logs.at(-1), /AgentRouter/)
  e.msg = `${email} ${password}`
  await core.bindCredentials()
  const stored = getEntry(e).accounts[0]
  assert.equal(stored.baseUrl, base)
  assert.equal(stored.type, 'sub2api')
  assert.equal(stored.authMode, 'email')
  assert.equal(stored.siteUserId, 88)
  assert.equal(stored.username, 'fake-user')
  assert.equal(stored.lastCheckinConfirmed, true)
  assert.equal(stored.lastBalance, '$12.84')
  assert.equal(loginCount, 1)
  assert.equal(posts, 1)
  const disk = JSON.parse(fs.readFileSync(path.join(dataDir, 'accounts.json'), 'utf8'))
  assert.ok(JSON.stringify(disk).includes('qqbot-user-yt8'))
  assert.ok(JSON.stringify(disk).includes('rt_fake-yt8'))
  pass('QQBot OpenID 私聊分步绑定、邮箱登录、首次签到与凭据落盘')

  const status = await adapter.getCheckinStatus(stored)
  assert.equal(status.ok, true)
  assert.equal(status.checked, true)
  assert.equal(status.shape.kind, 'yt8')
  assert.equal(status.awardText, '$0.50')
  assert.equal(status.balanceText, '$12.84')
  assert.equal(routeLog.includes('GET /api/v1/user/checkin/status'), true)
  const already = await checkinAccount(stored)
  assert.equal(already.status, 'already')
  assert.equal(already.award, '今日 +$0.50')
  assert.equal(posts, 1)
  pass('专用状态接口字段解析；本轮前已签不重复 POST')

  signed = false
  const before = await adapter.getCheckinStatus(stored)
  assert.equal(before.checked, false)
  assert.equal(before.awardText, null, '未签时 today_reward 只是可领金额')
  assert.equal(before.balanceText, '$12.34')
  const raw = data => ({ code: 0, data })
  assert.equal(parseYt8CheckinStatus({ status: 200, json: raw({}) }).ok, false)
  assert.equal(parseYt8CheckinStatus({ status: 200, json: raw({ checked_in_today: true, today_reward: null }) }).awardText, null)
  assert.equal(parseYt8CheckinStatus({ status: 200, json: raw({ checked_in_today: false, today_reward: 0.5 }) }).awardText, null)
  const fresh = await checkinAccount(stored)
  assert.equal(fresh.status, 'ok')
  assert.equal(fresh.award, '+$0.50')
  assert.equal(fresh.balance, '$12.84')
  assert.equal(posts, 2)
  pass('未签时只展示余额，领取后按 reward 显示实际奖励')

  signed = false
  claim = () => { signed = true; throw new Error(secret + password) }
  const recovered = await checkinAccount(stored)
  assert.equal(recovered.status, 'ok')
  assert.equal(recovered.award, '+$0.50')
  assert.equal(posts, 3)
  pass('领取响应丢失后只读复核到账，不重复 POST')

  signed = false
  claim = () => { signed = true; return Response.json({ code: 409, message: secret }, { status: 409 }) }
  const conflict = await adapter.checkin(stored)
  assert.equal(conflict.ok, true)
  assert.equal(conflict.already, true)
  assert.equal(conflict.awardText, '$0.50')
  assert.equal(posts, 4)
  pass('409 冲突经状态确认后才算今日已签')

  signed = false
  claim = null
  const freshAfterConflict = await checkinAccount({ ...stored, lastCheckinAt: null })
  assert.equal(freshAfterConflict.status, 'ok')
  assert.equal(posts, 5)
  signed = false
  claim = () => ok({})
  const unknown = await checkinAccount({ ...stored, lastCheckinAt: null })
  assert.equal(unknown.status, 'unknown')
  assert.equal(unknown.award, '')
  assert.equal(posts, 6)
  pass('空领取响应不伪造奖励，状态仍为未签时显示未确认')

  for (const statusCode of [401, 403, 429]) {
    signed = false
    claim = () => Response.json({ code: statusCode, message: secret }, { status: statusCode })
    const r = await adapter.checkin(stored)
    assert.equal(r.ok, false)
    assert.ok(!r.msg.includes(secret))
  }
  claim = () => Response.json({ code: 500, message: secret }, { status: 500 })
  const serverErr = await adapter.checkin(stored)
  assert.equal(serverErr.confirmed, false)
  assert.ok(!serverErr.msg.includes(secret))
  pass('401/403/429/500 可操作错误，不回显站点任意 message')

  const beforeCaptcha = loginCount
  settings = { ...settings, turnstile_enabled: true }
  Date.now = () => realNow() + 11 * 60 * 1000
  const captcha = await adapter.login({ baseUrl: base, loginEmail: email, password })
  assert.equal(captcha.ok, false)
  assert.match(captcha.msg, /人机验证/)
  assert.equal(loginCount, beforeCaptcha)
  pass('Turnstile 开启时浏览器关闭不会裸发密码（非真实过码验证）')
  Date.now = realNow
  settings = { ...settings, turnstile_enabled: false }

  const beforeGroup = loginCount
  Object.assign(e, { isGroup: true })
  e.msg = `#中转添加邮箱 ${base} ${email} ${password}`
  await core.addEmail()
  assert.match(logs.at(-1), /私聊/)
  e.msg = `#中转添加 ${base} ${email} ${password}`
  await core.add()
  assert.match(logs.at(-1), /邮箱密码/)
  assert.equal(loginCount, beforeGroup)
  pass('普通群与 QQBot 场景凭据保护，不在群里触发登录')

  claim = null
  signed = false
  const refreshesBefore = refreshCount
  stored.token = 'rt_fake-yt8'
  stored.tokenExpiresAt = 1
  await adapter.userInfo(stored)
  assert.equal(refreshCount, refreshesBefore + 1)
  assert.equal(stored.token, 'rt_fake-next')
  pass('access_token 过期时轮换 refresh_token 并落盘')

  assert.deepEqual(unexpected, [])
  assert.ok(!logs.join('\n').includes(password))
  assert.ok(!logs.join('\n').includes(secret))
  console.log(`PASS 羊驼中转站 ${passed} 项专项模拟；未登录真实账号、未发送 QQ 消息。`)
} finally {
  disposeBinds()
  global.fetch = originalFetch
  Date.now = realNow
  fs.rmSync(dataDir, { recursive: true })
}
