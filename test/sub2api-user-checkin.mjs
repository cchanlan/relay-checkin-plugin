/** 在不含 data/ 的隔离副本运行。网络、账号、消息均为模拟，不调用真实领取接口。 */
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const DATA = path.join(ROOT, 'data')
if (fs.existsSync(DATA)) throw new Error('禁止在含 data/ 的在线副本运行')
const BASE = 'https://xingchiapi.com'
const ACCESS = 'FAKE_ACCESS_XINGCHI'
const REFRESH = 'rt_FAKE_XINGCHI'
const SECRET = 'FAKE_SECRET_MUST_NOT_ECHO'
const logs = []
global.logger = Object.fromEntries(['info', 'mark', 'warn', 'error'].map(k => [k, (...a) => logs.push(a.join(' '))]))
global.Bot = { uin: 10000 }
const realFetch = global.fetch
let routes, calls, passed = 0, disposeBinds
const ok = data => ({ body: { code: 0, message: 'success', data } })
const state = extra => ({ enabled: true, claimed_today: false, amount: 3.5, total_count: 8, total_amount: 28, ...extra })
const tokens = extra => ({ access_token: ACCESS + '_NEW', refresh_token: REFRESH + '_NEW', expires_in: 86400, ...extra })
const account = extra => ({ name: 'xingchiapi.com', baseUrl: BASE, type: 'sub2api', authMode: 'refresh',
  token: REFRESH, accessToken: ACCESS, tokenExpiresAt: Date.now() + 86400000, siteUserId: null, auto: true, ...extra })
function defaults() {
  calls = []
  routes = {
    'GET /settings/public': ok({ registration_enabled: true, turnstile_enabled: true, site_name: '星驰API公益站' }),
    'POST /auth/refresh': ok(tokens()),
    'GET /auth/me': ok({ id: 17, username: 'fake-linuxdo', balance: 43.36 }),
    'GET /user/checkin': ok(state()),
    'POST /user/checkin': opts => {
      assert.equal(opts.body, null, '领取不带请求体')
      assert.ok(opts.headers.Authorization.startsWith('Bearer '))
      return ok({ amount: 3.5, status: state({ claimed_today: true }) })
    }
  }
}
global.fetch = async (url, opts = {}) => {
  const parsed = new URL(url)
  const key = (opts.method || 'GET') + ' ' + parsed.pathname.slice('/api/v1'.length)
  assert.ok(parsed.pathname.startsWith('/api/v1/'))
  calls.push({ key, url: String(url) })
  assert.ok(routes[key], '未定义模拟路由: ' + key)
  const r = typeof routes[key] === 'function' ? await routes[key](opts) : routes[key]
  return { status: r.status ?? 200, text: async () => JSON.stringify(r.body), headers: { get: () => 'application/json', getSetCookie: () => [] } }
}
const count = key => calls.filter(c => c.key === key).length
async function test(name, fn) { defaults(); await fn(); passed++; console.log('OK ' + name) }
try {
  const { installHost } = await import('../host/index.js')
  const { createTrssHost } = await import('../host/trss.js')
  installHost({ ...createTrssHost(), renderTemplate: async () => false })
  const { getConfig } = await import('../models/config.js')
  const cfg = getConfig()
  cfg.proxy = { url: '', hosts: [], useForBrowser: false }
  cfg.security.allowedPrivateHosts = ['xingchiapi.com', 'alternate.test']
  cfg.browser.enable = false
  cfg.request.retry = 0
  cfg.bind.groupRecallSec = 0
  const { default: adapter, parseUserCheckinStatus } = await import('../models/adapters/sub2api.js')
  const { probeSub2apiSite } = await import('../models/adapters/index.js')
  const { checkinAccount } = await import('../models/executor.js')
  const { upsertAccount } = await import('../models/store.js')
  const { RelayCheckinCore, disposeBinds: dispose } = await import('../apps/checkin.js')
  disposeBinds = dispose
  function core(msg = '') {
    const replies = []
    const e = { user_id: 8917, self_id: 10000, isGroup: false, isMaster: false, msg, raw_message: msg }
    return { replies, c: new RelayCheckinCore({ e, reply: async text => { replies.push(String(text)); return {} } }) }
  }

  await test('公共配置识别星驰为 Sub2API', async () => {
    const result = await probeSub2apiSite(BASE)
    assert.equal(result.ok, true)
    assert.equal(result.siteName, '星驰API公益站')
  })
  await test('星驰直接读专用状态，不探测旧签到接口', async () => {
    const result = await adapter.getCheckinStatus(account())
    assert.equal(result.ok, true)
    assert.equal(result.checked, false)
    assert.equal(result.shape.kind, 'user')
    assert.deepEqual(calls.map(c => c.key), ['GET /user/checkin'])
  })
  await test('领取金额来自领取响应，POST 不带请求体', async () => {
    const result = await adapter.checkin(account())
    assert.equal(result.confirmed, true)
    assert.equal(result.awardText, '$3.50')
    assert.equal(result.balanceText, null)
    assert.equal(count('POST /user/checkin'), 1)
  })
  await test('状态中的配置金额与累计金额不冒充已领取奖励或余额', async () => {
    routes['GET /user/checkin'] = ok(state({ claimed_today: true, amount: 99, total_amount: 9999 }))
    const result = await adapter.checkin(account())
    assert.equal(result.already, true)
    assert.equal(result.awardText, null)
    assert.equal(result.balanceText, null)
    assert.equal(count('POST /user/checkin'), 0)
  })
  await test('签到关闭不领取，关闭时允许省略配置金额', async () => {
    routes['GET /user/checkin'] = ok({ enabled: false, claimed_today: false })
    const result = await adapter.checkin(account())
    assert.equal(result.ok, false)
    assert.equal(count('POST /user/checkin'), 0)
  })
  for (const [label, extra] of [
    ['缺少开关', { enabled: undefined }], ['缺少今日状态', { claimed_today: undefined }],
    ['状态不是布尔值', { claimed_today: 'false' }], ['金额为空', { amount: null }],
    ['金额为负数', { amount: -1 }], ['金额为零', { amount: 0 }], ['金额不是数字', { amount: 'oops' }]
  ]) await test(label + '时不领取', async () => {
    routes['GET /user/checkin'] = ok(state(extra))
    assert.equal((await adapter.checkin(account())).ok, false)
    assert.equal(count('POST /user/checkin'), 0)
  })
  await test('HTTP 错误与业务错误不能当作有效状态', async () => {
    assert.equal(parseUserCheckinStatus({ status: 500, json: { code: 0, data: state() } }).ok, false)
    assert.equal(parseUserCheckinStatus({ status: 200, json: { code: 9, data: state() } }).ok, false)
  })
  await test('L 站账号自动读取 ID 和真实美元余额', async () => {
    const result = await adapter.userInfo(account())
    assert.equal(result.siteUserId, 17)
    assert.equal(result.balanceText, '$43.36')
    assert.equal(count('POST /auth/refresh'), 0)
  })
  await test('过期访问令牌刷新后立即保存新令牌对', async () => {
    const saved = upsertAccount({ user_id: 8918, self_id: 10000 }, account({ tokenExpiresAt: 1 })).account
    assert.equal((await adapter.userInfo(saved)).ok, true)
    assert.equal(saved.token, REFRESH + '_NEW')
    assert.equal(saved.accessToken, ACCESS + '_NEW')
    const disk = JSON.parse(fs.readFileSync(path.join(DATA, 'accounts.json'), 'utf8'))
    assert.equal(disk['u:8918'].accounts[0].token, REFRESH + '_NEW')
    assert.ok(disk['u:8918'].accounts[0].tokenExpiresAt > Date.now())
  })
  await test('并发查余额和签到只消费一次刷新令牌', async () => {
    const a = account({ tokenExpiresAt: 1 })
    let release, started
    const gate = new Promise(resolve => { release = resolve })
    const entered = new Promise(resolve => { started = resolve })
    routes['POST /auth/refresh'] = async () => { started(); await gate; return ok(tokens()) }
    const info = adapter.userInfo(a)
    await entered
    const status = adapter.getCheckinStatus(a)
    release()
    const results = await Promise.all([info, status])
    assert.ok(results.every(r => r.ok))
    assert.equal(count('POST /auth/refresh'), 1)
  })
  await test('已轮换的访问令牌遭遇 401 时只刷新并重试一次', async () => {
    let reads = 0
    routes['GET /auth/me'] = () => ++reads === 1
      ? { status: 401, body: { code: 'UNAUTHORIZED' } }
      : ok({ id: 17, balance: 43.36 })
    assert.equal((await adapter.userInfo(account())).ok, true)
    assert.equal(count('POST /auth/refresh'), 1)
    assert.equal(count('GET /auth/me'), 2)
  })
  await test('轮换响应缺少新 refresh token 时不覆盖原凭据', async () => {
    const a = account({ tokenExpiresAt: 1 })
    routes['POST /auth/refresh'] = ok(tokens({ refresh_token: undefined }))
    assert.equal((await adapter.renew(a)).ok, false)
    assert.equal(a.token, REFRESH)
    assert.equal(a.accessToken, ACCESS)
  })
  await test('刷新令牌无效时不回显站点消息或要求 L 站密码', async () => {
    routes['POST /auth/refresh'] = { status: 401, body: { code: 'UNAUTHORIZED', message: SECRET } }
    const result = await adapter.userInfo(account({ tokenExpiresAt: 1 }), { allowBrowser: false })
    assert.equal(result.ok, false)
    assert.match(result.msg, /重新绑定/)
    assert.ok(!result.msg.includes(SECRET))
    assert.equal(count('POST /auth/refresh'), 1)
  })
  await test('刷新响应丢失不重发，不泄露请求中的凭据', async () => {
    routes['POST /auth/refresh'] = () => { throw new Error(SECRET + REFRESH) }
    const result = await adapter.renew(account())
    assert.equal(result.ok, false)
    assert.match(result.msg, /未确认/)
    assert.ok(!result.msg.includes(REFRESH))
    assert.equal(count('POST /auth/refresh'), 1)
  })
  await test('单独 refresh token 绑定无需邮箱、密码、手填 ID', async () => {
    const { c } = core()
    const result = await c.verifySub2apiRefresh({ baseUrl: BASE, host: 'xingchiapi.com' }, REFRESH, { siteName: '星驰' })
    assert.equal(result.ok, true)
    assert.equal(result.info.siteUserId, 17)
    assert.equal(result.account.authMode, 'refresh')
    assert.equal(result.account.token, REFRESH + '_NEW')
    assert.equal(result.account.loginEmail, null)
    assert.equal(result.account.password, null)
  })
  await test('普通添加提示邮箱与第三方登录两条入口', async () => {
    const { c, replies } = core('#中转添加 https://xingchiapi.com')
    await c.add()
    assert.match(replies.join('\n'), /#中转添加邮箱/)
    assert.match(replies.join('\n'), /#中转添加刷新令牌/)
    assert.match(replies.join('\n'), /无需填写用户 ID/)
  })
  await test('重复领取错误必须由只读状态确认', async () => {
    let claimed = false
    routes['GET /user/checkin'] = () => ok(state({ claimed_today: claimed }))
    routes['POST /user/checkin'] = () => { claimed = true; return { status: 409, body: { code: 409, reason: 'CHECKIN_ALREADY_CLAIMED' } } }
    const result = await adapter.checkin(account())
    assert.equal(result.already, true)
    assert.equal(result.confirmed, true)
    assert.equal(count('POST /user/checkin'), 1)
  })
  await test('重复领取错误但状态仍未签不冒充成功', async () => {
    routes['POST /user/checkin'] = { status: 409, body: { code: 409, reason: 'CHECKIN_ALREADY_CLAIMED' } }
    assert.equal((await adapter.checkin(account())).ok, false)
  })
  await test('领取响应丢失由完整执行器复核成功，只发一次 POST', async () => {
    let claimed = false
    routes['GET /user/checkin'] = () => ok(state({ claimed_today: claimed }))
    routes['POST /user/checkin'] = () => { claimed = true; throw new Error(SECRET + ACCESS) }
    const result = await checkinAccount(account())
    assert.equal(result.status, 'ok')
    assert.equal(result.msg, '')
    assert.equal(count('POST /user/checkin'), 1)
    assert.ok(!result.award.includes('3.50'), '响应丢失时不从配置奖励猜测实际到账')
  })
  await test('领取未确认不写签到成功日期', async () => {
    routes['POST /user/checkin'] = () => { throw new Error(SECRET) }
    const a = account()
    const result = await checkinAccount(a)
    assert.equal(result.status, 'unknown')
    assert.ok(!a.lastCheckinDate)
    assert.equal(count('POST /user/checkin'), 1)
  })
  await test('业务拒绝不回显站点任意消息', async () => {
    routes['POST /user/checkin'] = { status: 400, body: { code: 3, message: SECRET } }
    const result = await adapter.checkin(account())
    assert.equal(result.ok, false)
    assert.ok(!result.msg.includes(SECRET))
  })
  await test('畸形领取响应与 HTTP500 不冒充已确认成功', async () => {
    for (const r of [ok({}), { ...ok({ amount: 3.5, status: state({ claimed_today: true }) }), status: 500 }]) {
      routes['POST /user/checkin'] = r
      assert.equal((await adapter.checkin(account())).confirmed, false)
    }
  })
  await test('未知同类站点仍能依次探测并缓存新形态', async () => {
    for (const p of ['/checkin/status', '/check-in/status', '/tbe-sponsor-checkin/status']) {
      routes['GET ' + p] = { status: 404, body: {} }
    }
    const a = account({ baseUrl: 'https://alternate.test' })
    assert.equal((await adapter.getCheckinStatus(a)).ok, true)
    assert.equal(calls.length, 4)
    calls = []
    assert.equal((await adapter.getCheckinStatus(a)).ok, true)
    assert.deepEqual(calls.map(c => c.key), ['GET /user/checkin'])
  })
  assert.ok(!logs.join('\n').includes(SECRET), '日志不能包含服务端回显或异常中的敏感内容')
  console.log(`PASS ${passed} groups (mock requests only)`)
} finally {
  disposeBinds?.()
  global.fetch = realFetch
  if (fs.existsSync(DATA)) fs.rmSync(DATA, { recursive: true, force: true })
}
