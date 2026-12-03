/** 必须在不含 data/ 的隔离副本运行。网络、账号和消息均为模拟。 */
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const DATA = path.join(ROOT, 'data')
if (fs.existsSync(DATA)) throw new Error('禁止在含 data/ 的在线副本运行')
const BASE = 'https://sub.omniai.cc'
const ACCESS = 'FAKE_OMNIAI_ACCESS'
const REFRESH = 'rt_FAKE_OMNIAI_REFRESH'
const EMAIL = 'omniai-test@example.invalid'
const PASSWORD = 'FAKE_OMNIAI_PASSWORD'
const SECRET = 'FAKE_SECRET_MUST_NOT_ECHO'
const logs = []
global.logger = Object.fromEntries(['info', 'mark', 'warn', 'error'].map(k => [k, (...a) => logs.push(a.join(' '))]))
global.Bot = { uin: 10000 }
const realFetch = global.fetch
let routes, calls, passed = 0, disposeBinds
const ok = data => ({ body: { code: 0, message: 'success', data } })
const state = extra => ({ enabled: true, checked_in: false, can_checkin: true, amount: 80,
  base_amount: 50, tomorrow_amount: 90, month_total: 210, month_count: 3, streak: 3,
  month: '2026-12', period_key: '2026-12-03', next_reset_at: '2026-12-04T00:00:00+08:00', ...extra })
const signed = extra => state({ checked_in: true, can_checkin: false, ...extra })
const tokens = () => ({ access_token: ACCESS + '_NEW', refresh_token: REFRESH + '_NEW', expires_in: 86400 })
const account = extra => ({ name: 'sub.omniai.cc', baseUrl: BASE, type: 'sub2api', authMode: 'email',
  loginEmail: EMAIL, password: PASSWORD, token: REFRESH, accessToken: ACCESS,
  tokenExpiresAt: Date.now() + 86400000, siteUserId: 17, auto: true, ...extra })
function defaults() {
  calls = []
  routes = {
    'GET /api/v1/settings/public': ok({ registration_enabled: true, turnstile_enabled: false,
      tencent_captcha_enabled: false, aliyun_captcha_enabled: false, site_name: 'OmniAi' }),
    'POST /api/v1/auth/login': opts => {
      assert.deepEqual(JSON.parse(opts.body), { email: EMAIL, password: PASSWORD })
      return ok({ ...tokens(), user: { id: 17, email: EMAIL } })
    },
    'POST /api/v1/auth/refresh': opts => {
      assert.deepEqual(JSON.parse(opts.body), { refresh_token: REFRESH })
      return ok(tokens())
    },
    'GET /api/v1/auth/me': ok({ id: 17, email: EMAIL, balance: 543.21 }),
    'GET /api/checkin/status': ok(state()),
    'POST /api/checkin': opts => {
      assert.equal(opts.body, null)
      assert.ok(opts.headers.Authorization.startsWith('Bearer '))
      return ok({ amount: 80 })
    }
  }
}
global.fetch = async (url, opts = {}) => {
  const parsed = new URL(url)
  const key = (opts.method || 'GET') + ' ' + parsed.pathname
  calls.push({ key, url: String(url) })
  assert.ok(routes[key], '未定义模拟路由: ' + key)
  const r = typeof routes[key] === 'function' ? await routes[key](opts) : routes[key]
  return { status: r.status ?? 200, text: async () => JSON.stringify(r.body), headers: { get: () => 'application/json', getSetCookie: () => [] } }
}
const count = key => calls.filter(c => c.key === key).length
const posts = () => count('POST /api/checkin')
async function test(name, fn) { defaults(); await fn(); passed++; console.log('OK ' + name) }
try {
  const { installHost } = await import('../host/index.js')
  const { createTrssHost } = await import('../host/trss.js')
  installHost({ ...createTrssHost(), renderTemplate: async () => false })
  const { getConfig } = await import('../models/config.js')
  const cfg = getConfig()
  cfg.proxy = { url: '', hosts: [], useForBrowser: false }
  cfg.security.allowedPrivateHosts = ['sub.omniai.cc', 'sub.omniai.cc.evil.test', 'sub.omniai.cc.']
  cfg.browser.enable = false
  cfg.request.retry = 0
  cfg.bind.groupRecallSec = 0
  const { default: adapter, parseOmniaiStatus } = await import('../models/adapters/sub2api.js')
  const { probeSub2apiSite, normalizeBaseUrl } = await import('../models/adapters/index.js')
  const { checkinAccount } = await import('../models/executor.js')
  const { upsertAccount } = await import('../models/store.js')
  const { RelayCheckinCore, disposeBinds: dispose } = await import('../apps/checkin.js')
  disposeBinds = dispose
  const core = () => new RelayCheckinCore({ e: { user_id: 8930, self_id: 10000, isGroup: false, isMaster: false }, reply: async () => ({}) })

  await test('站点根地址识别 OmniAI，带路径地址给出明确提示', async () => {
    assert.throws(() => normalizeBaseUrl(BASE + '/dashboard'), /根地址/)
    const site = normalizeBaseUrl(BASE)
    assert.equal(site, BASE)
    assert.equal((await probeSub2apiSite(site)).siteName, 'OmniAi')
  })
  await test('邮箱绑定走 HTTP 登录，自动获取 ID 和真实美元余额', async () => {
    const result = await core().verifyEmail({ baseUrl: normalizeBaseUrl(BASE), host: 'sub.omniai.cc' }, EMAIL, PASSWORD)
    assert.equal(result.ok, true)
    assert.equal(result.account.type, 'sub2api')
    assert.equal(result.account.siteUserId, 17)
    assert.equal(result.account.token, REFRESH + '_NEW')
    assert.equal(result.info.balanceText, '$543.21')
    assert.equal(count('POST /api/v1/auth/login'), 1)
    assert.equal(posts(), 0, '验证登录本身不领取')
  })
  await test('访问令牌过期后续期且立即持久化', async () => {
    const a = upsertAccount({ user_id: 8931, self_id: 10000 }, account({ tokenExpiresAt: 1 })).account
    assert.equal((await adapter.getCheckinStatus(a)).ok, true)
    const disk = JSON.parse(fs.readFileSync(path.join(DATA, 'accounts.json'), 'utf8'))
    assert.equal(disk['u:8931'].accounts[0].token, REFRESH + '_NEW')
    assert.equal(count('POST /api/v1/auth/login'), 0)
  })
  await test('刷新失效自动用邮箱密码重登', async () => {
    routes['POST /api/v1/auth/refresh'] = { status: 401, body: { code: 'UNAUTHORIZED', message: SECRET } }
    assert.equal((await adapter.getCheckinStatus(account({ tokenExpiresAt: 1 }))).ok, true)
    assert.equal(count('POST /api/v1/auth/login'), 1)
  })
  await test('直接使用独立签到状态接口，不探测旧路径', async () => {
    const r = await adapter.getCheckinStatus(account())
    assert.equal(r.shape.kind, 'omniai')
    assert.equal(r.canCheckin, true)
    assert.equal(r.awardText, null)
    assert.equal(r.balanceText, null)
    assert.deepEqual(calls.map(c => c.key), ['GET /api/checkin/status'])
  })
  await test('域名尾点仍识别专用接口', async () => {
    assert.equal((await adapter.getCheckinStatus(account({ baseUrl: 'https://SUB.OMNIAI.CC.' }))).shape.kind, 'omniai')
  })
  await test('相似域名不套用 OmniAI 接口', async () => {
    for (const p of ['/checkin/status', '/check-in/status', '/tbe-sponsor-checkin/status', '/user/checkin']) routes['GET /api/v1' + p] = { status: 404, body: {} }
    assert.equal((await adapter.getCheckinStatus(account({ baseUrl: 'https://sub.omniai.cc.evil.test' }))).supported, false)
    assert.equal(count('GET /api/checkin/status'), 0)
  })
  await test('领取响应为实际奖励，不使用预计奖励或累计金额', async () => {
    routes['POST /api/checkin'] = opts => { assert.equal(opts.body, null); return ok({ amount: 37.25, month_total: 999 }) }
    const r = await adapter.checkin(account())
    assert.equal(r.confirmed, true)
    assert.equal(r.awardText, '$37.25')
    assert.equal(r.balanceText, null)
    assert.equal(posts(), 1)
  })
  await test('已签读取实际今日金额，不再 POST', async () => {
    routes['GET /api/checkin/status'] = ok(signed({ amount: 80, tomorrow_amount: 90 }))
    const r = await checkinAccount(account())
    assert.equal(r.status, 'already')
    assert.equal(r.award, '今日 +$80.00')
    assert.equal(r.balance, '$543.21')
    assert.equal(posts(), 0)
  })
  await test('签到暂停允许省略奖励且不领取', async () => {
    routes['GET /api/checkin/status'] = ok(state({ enabled: false, can_checkin: false, amount: undefined }))
    assert.equal((await adapter.checkin(account())).ok, false)
    assert.equal(posts(), 0)
  })
  await test('未签但不可领取时不 POST', async () => {
    routes['GET /api/checkin/status'] = ok(state({ can_checkin: false }))
    assert.equal((await adapter.checkin(account())).ok, false)
    assert.equal(posts(), 0)
  })
  for (const [label, extra] of [
    ['缺少开关', { enabled: undefined }], ['缺少已签状态', { checked_in: undefined }],
    ['缺少领取开关', { can_checkin: undefined }], ['错误布尔值', { checked_in: 'false' }],
    ['已签仍可领取', { checked_in: true }], ['暂停仍可领取', { enabled: false }],
    ['金额为空', { amount: null }], ['金额为负', { amount: -1 }], ['金额为布尔', { amount: false }],
    ['金额非数字', { amount: 'oops' }]
  ]) await test(label + '时拒绝领取', async () => {
    routes['GET /api/checkin/status'] = ok(state(extra))
    assert.equal((await adapter.checkin(account())).ok, false)
    assert.equal(posts(), 0)
  })
  await test('HTTP 错误和业务失败不当作有效状态', async () => {
    assert.equal(parseOmniaiStatus({ status: 500, json: ok(state()).body }).ok, false)
    assert.equal(parseOmniaiStatus({ status: 200, json: { code: 5, data: state() } }).ok, false)
  })
  await test('重复领取 409 只有状态确认后才算已签', async () => {
    let signedNow = false
    routes['GET /api/checkin/status'] = () => ok(signedNow ? signed() : state())
    routes['POST /api/checkin'] = () => { signedNow = true; return { status: 409, body: { code: 409, message: SECRET } } }
    const r = await adapter.checkin(account())
    assert.equal(r.already, true)
    assert.equal(r.confirmed, true)
    assert.equal(posts(), 1)
  })
  await test('409 后仍未签不能报告成功', async () => {
    routes['POST /api/checkin'] = { status: 409, body: { code: 409 } }
    assert.equal((await adapter.checkin(account())).ok, false)
  })
  await test('状态读取 401 自动刷新一次再请求原路径', async () => {
    let reads = 0
    routes['GET /api/checkin/status'] = () => ++reads === 1 ? { status: 401, body: {} } : ok(state())
    assert.equal((await adapter.getCheckinStatus(account())).ok, true)
    assert.equal(count('POST /api/v1/auth/refresh'), 1)
    assert.equal(count('GET /api/checkin/status'), 2)
  })
  await test('网络响应丢失后只读复核到账，POST 不重发', async () => {
    let signedNow = false
    routes['GET /api/checkin/status'] = () => ok(signedNow ? signed({ amount: 87.5 }) : state())
    routes['POST /api/checkin'] = () => { signedNow = true; throw new Error(SECRET + ACCESS) }
    const a = account()
    const r = await checkinAccount(a)
    assert.equal(r.status, 'ok')
    assert.equal(r.award, '+$87.50')
    assert.equal(r.msg, '')
    assert.ok(a.lastCheckinAt)
    assert.equal(posts(), 1)
  })
  await test('领取未确认不写成功日期', async () => {
    routes['POST /api/checkin'] = () => { throw new Error(SECRET) }
    const a = account()
    assert.equal((await checkinAccount(a)).status, 'unknown')
    assert.ok(!a.lastCheckinAt)
    assert.equal(posts(), 1)
  })
  await test('完整签到流程记录真实奖励与余额', async () => {
    let signedNow = false
    routes['GET /api/checkin/status'] = () => ok(signedNow ? signed() : state())
    routes['POST /api/checkin'] = () => { signedNow = true; return ok({ amount: 80 }) }
    const r = await checkinAccount(account())
    assert.equal(r.status, 'ok')
    assert.equal(r.award, '+$80.00')
    assert.equal(r.balance, '$543.21')
    assert.equal(posts(), 1)
  })
  await test('畸形领取响应和 500 不报告已确认', async () => {
    for (const r of [ok({}), ok({ amount: null }), ok({ amount: -5 }), { ...ok({ amount: 80 }), status: 500 }, { body: { code: 9, data: { amount: 80 } } }]) {
      routes['POST /api/checkin'] = r
      assert.equal((await adapter.checkin(account())).confirmed, false)
    }
  })
  await test('403 和 429 返回可操作提示，不回显任意站点消息', async () => {
    for (const status of [403, 429, 400]) {
      routes['POST /api/checkin'] = { status, body: { code: status, message: SECRET } }
      const r = await adapter.checkin(account())
      assert.equal(r.ok, false)
      assert.ok(!r.msg.includes(SECRET))
    }
  })
  assert.ok(!logs.join('\n').includes(SECRET))
  assert.ok(!logs.join('\n').includes(PASSWORD))
  console.log(`PASS ${passed} groups (mock requests only)`)
} finally {
  disposeBinds?.()
  global.fetch = realFetch
  if (fs.existsSync(DATA)) fs.rmSync(DATA, { recursive: true, force: true })
}
