/** Must run in an isolated checkout without data/. Network, accounts, and messages are mocked. */
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import { constants, generateKeyPairSync, privateDecrypt, createDecipheriv } from 'node:crypto'
import { fileURLToPath } from 'node:url'

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const DATA = path.join(ROOT, 'data')
if (fs.existsSync(path.join(DATA, 'accounts.json'))) throw new Error('Refusing to run tests beside accounts.json; use an isolated checkout')

const BASE = 'https://www.openastra.cloud'
const PROFILE = `${BASE}/profile`
const EMAIL = 'openastra-test@example.invalid'
const PASSWORD = 'FAKE_OPENASTRA_PASSWORD'
const SECRET = 'FAKE_LOGIN_RESPONSE_SECRET_MUST_NOT_ECHO'
const ACCESS = 'FAKE_OPENASTRA_ACCESS'
const REFRESH_COOKIE = 'refresh_cookie=FAKE_REFRESH_ONE'
const logs = []
const calls = []
let routes
let passed = 0
let completed = false
let disposeBinds
const realFetch = global.fetch
const publicSettings = extra => ({
  system_name: 'OpenAstra', password_login_enabled: true,
  password_login_encryption_enabled: false, turnstile_check: false,
  turnstile_site_key: '', checkin_enabled: true, ...extra
})
const bundle = (access = ACCESS, sid = 'sid-one', expires = Math.floor(Date.now() / 1000) + 900) => ({
  access_token: access, token_type: 'Bearer', access_expires_at: expires,
  user: { id: 17, username: 'astra-user', role: 1 },
  session: { sid, login_method: 'password', ip: '127.0.0.1', user_agent: 'test',
    created_at: 1, last_active_at: 1, expires_at: Math.floor(Date.now() / 1000) + 86400 }
})
const account = extra => ({
  name: 'www.openastra.cloud', baseUrl: BASE, type: 'openastra', authMode: 'email',
  loginEmail: EMAIL, password: PASSWORD, token: '', tokenExpiresAt: null,
  authCookie: '', authSessionId: '', siteUserId: null, auto: true, ...extra
})
function defaults() {
  calls.length = 0
  routes = {
    'GET /api/status': () => ({ body: { success: true, data: publicSettings() } }),
    'POST /api/user/login': opts => {
      const url = new URL(opts.url)
      assert.equal(url.searchParams.get('turnstile'), '')
      const body = JSON.parse(opts.body)
      assert.equal(body.username, EMAIL)
      assert.equal(body.password, PASSWORD)
      return { body: { success: true, data: bundle() }, cookies: [`${REFRESH_COOKIE}; Path=/api/user/auth; HttpOnly; Secure; SameSite=Strict`] }
    },
    'GET /api/user/self': opts => {
      assert.match(opts.headers.Authorization, /^Bearer FAKE_OPENASTRA_ACCESS(?:_2)?$/)
      return { body: { success: true, data: { id: 17, username: 'astra-user', quota: 1250000, used_quota: 50000 } } }
    },
    'GET /api/user/checkin': opts => {
      assert.match(opts.headers.Authorization, /^Bearer FAKE_OPENASTRA_ACCESS(?:_2)?$/)
      return { body: { success: true, data: { stats: { checked_in_today: false, records: [] }, turnstile_site_key: 'fake-site-key' } } }
    },
    'POST /api/user/checkin': opts => {
      assert.match(opts.headers.Authorization, /^Bearer FAKE_OPENASTRA_ACCESS(?:_2)?$/)
      assert.equal(opts.body, null)
      return { body: { success: true, message: 'success', data: { quota_awarded: 2500 } } }
    },
    'POST /api/user/auth/refresh': opts => {
      assert.equal(opts.headers.Cookie, REFRESH_COOKIE)
      assert.equal(opts.headers['X-Auth-Session'], 'sid-one')
      return { body: { success: true, data: bundle('FAKE_OPENASTRA_ACCESS_2', 'sid-two') },
        cookies: ['refresh_cookie=FAKE_REFRESH_TWO; Path=/api/user/auth; HttpOnly; Secure; SameSite=Strict'] }
    }
  }
}

global.logger = Object.fromEntries(['info', 'mark', 'warn', 'error'].map(k => [k, (...a) => logs.push(a.join(' '))]))
global.Bot = { uin: 10000 }
global.fetch = async (url, opts = {}) => {
  const parsed = new URL(url)
  const key = `${String(opts.method || 'GET').toUpperCase()} ${parsed.pathname}`
  calls.push({ key, url: String(url) })
  const route = routes[key]
  assert.ok(route, `Unmocked route: ${key}`)
  const response = typeof route === 'function' ? await route({ ...opts, url: String(url) }) : route
  const headers = {
    get: name => String(name).toLowerCase() === 'content-type' ? 'application/json' : null,
    getSetCookie: () => response.cookies || []
  }
  return { status: response.status ?? 200, headers, text: async () => JSON.stringify(response.body) }
}

async function test(name, fn) {
  defaults()
  await fn()
  passed++
  console.log(`OK ${name}`)
}

try {
  const { installHost } = await import('../host/index.js')
  const { createTrssHost } = await import('../host/trss.js')
  installHost({ ...createTrssHost(), renderTemplate: async () => false })
  const { getConfig } = await import('../models/config.js')
  const cfg = getConfig()
  cfg.proxy = { url: '', hosts: [], useForBrowser: false }
  cfg.security.allowedPrivateHosts = ['www.openastra.cloud']
  cfg.browser.enable = false
  cfg.request.retry = 0
  cfg.bind.groupRecallSec = 0

  const { normalizeBaseUrl, preferredBindingForHost, bindingRestrictionForSite, getAdapter, getAccountAdapter } = await import('../models/adapters/index.js')
  const { isOpenAstraSite } = await import('../models/checkin-policy.js')
  const { default: adapter } = await import('../models/adapters/openastra.js')
  const { RelayCheckinCore, disposeBinds: dispose } = await import('../apps/checkin.js')
  disposeBinds = dispose
  const core = (e = {}) => new RelayCheckinCore({
    e: { user_id: 8930, self_id: 10000, isGroup: false, isMaster: false, msg: '', ...e },
    reply: async text => { replies.push(String(text)); return {} }
  })
  let replies = []

  await test('将指定个人页规范化到站点根地址并限定官方主机', async () => {
    assert.equal(normalizeBaseUrl(PROFILE), BASE)
    assert.equal(normalizeBaseUrl('HTTPS://WWW.OPENASTRA.CLOUD/PROFILE/'), BASE)
    assert.equal(isOpenAstraSite({ baseUrl: BASE }), true)
    assert.equal(isOpenAstraSite({ baseUrl: 'https://www.openastra.cloud.evil.test' }), false)
    assert.equal(preferredBindingForHost('www.openastra.cloud'), 'email')
    assert.match(bindingRestrictionForSite({ baseUrl: BASE, host: 'www.openastra.cloud' }, 'token'), /邮箱密码登录/)
    assert.equal(getAdapter('openastra'), adapter)
    assert.equal(getAccountAdapter(account()), adapter)
    assert.throws(() => normalizeBaseUrl('https://www.openastra.cloud/profile/extra'), /根地址/)
  })

  await test('邮箱登录取 access token、刷新 Cookie 和站点用户信息', async () => {
    const result = await core().verifyEmail({ baseUrl: BASE, host: 'www.openastra.cloud' }, EMAIL, PASSWORD)
    assert.equal(result.ok, true)
    assert.equal(result.account.type, 'openastra')
    assert.equal(result.account.siteUserId, 17)
    assert.equal(result.account.token, ACCESS)
    assert.equal(result.account.authSessionId, 'sid-one')
    assert.equal(result.account.authCookie, REFRESH_COOKIE)
    assert.equal(result.info.balanceText, '$2.50')
    assert.equal(calls.filter(c => c.key === 'POST /api/user/login').length, 1)
    assert.equal(calls.some(c => c.key === 'POST /api/user/checkin'), false, '验证登录阶段不签到')
  })

  await test('签到状态与领取委托 New API 路由，凭据只用 Bearer 访问令牌', async () => {
    const a = account({ token: ACCESS, tokenExpiresAt: Date.now() + 900000,
      authSessionId: 'sid-one', authCookie: REFRESH_COOKIE, siteUserId: 17 })
    const status = await adapter.getCheckinStatus(a)
    assert.equal(status.ok, true)
    assert.equal(status.checked, false)
    assert.equal(status.turnstileSiteKey, 'fake-site-key')
    const checkin = await adapter.checkin(a)
    assert.equal(checkin.ok, true)
    assert.equal(checkin.awardQuota, 2500)
    assert.equal(calls.filter(c => c.key === 'POST /api/user/checkin').length, 1)
  })

  await test('access token 过期后刷新并原子持久化轮换后的 Cookie', async () => {
    const { upsertAccount } = await import('../models/store.js')
    const stored = upsertAccount({ user_id: 8931, self_id: 10000 }, account({
      token: 'FAKE_EXPIRED_ACCESS', tokenExpiresAt: 1,
      authSessionId: 'sid-one', authCookie: REFRESH_COOKIE, siteUserId: 17
    })).account
    assert.equal((await adapter.getCheckinStatus(stored)).ok, true)
    assert.equal(stored.token, 'FAKE_OPENASTRA_ACCESS_2')
    assert.equal(stored.authCookie, 'refresh_cookie=FAKE_REFRESH_TWO')
    assert.equal(stored.authSessionId, 'sid-two')
    const disk = JSON.parse(fs.readFileSync(path.join(DATA, 'accounts.json'), 'utf8'))
    assert.equal(disk['u:8931'].accounts[0].token, 'FAKE_OPENASTRA_ACCESS_2')
    assert.equal(disk['u:8931'].accounts[0].authCookie, 'refresh_cookie=FAKE_REFRESH_TWO')
  })

  await test('站点要求 Turnstile 但浏览器方案关闭时不提交登录', async () => {
    routes['GET /api/status'] = { body: { success: true, data: publicSettings({
      turnstile_check: true, turnstile_site_key: 'fake-site-key'
    }) } }
    const result = await adapter.login(account())
    assert.equal(result.ok, false)
    assert.match(result.msg, /打开浏览器方案/)
    assert.equal(calls.some(c => c.key === 'POST /api/user/login'), false)
  })

  const pair = generateKeyPairSync('rsa', {
    modulusLength: 2048,
    publicKeyEncoding: { type: 'spki', format: 'pem' },
    privateKeyEncoding: { type: 'pkcs8', format: 'pem' }
  })
  await test('按站点配置加密短密码和超长密码后提交登录', async () => {
    routes['GET /api/status'] = { body: { success: true, data: publicSettings({ password_login_encryption_enabled: true }) } }
    routes['GET /api/user/login/encryption-key'] = { body: { success: true, data: { kid: 'test-kid', public_key: pair.publicKey } } }
    let captured
    routes['POST /api/user/login'] = opts => {
      captured = JSON.parse(opts.body)
      return { body: { success: true, data: bundle() }, cookies: [`${REFRESH_COOKIE}; Path=/api/user/auth; HttpOnly`] }
    }
    const a = account()
    assert.equal((await adapter.login(a)).ok, true)
    assert.equal(captured.username, EMAIL)
    assert.equal(captured.password, undefined)
    assert.equal(captured.encryption_key_id, 'test-kid')
    const plain = privateDecrypt({ key: pair.privateKey, padding: constants.RSA_PKCS1_OAEP_PADDING, oaepHash: 'sha256' }, Buffer.from(captured.password_encrypted, 'base64'))
    assert.equal(plain.toString('utf8'), PASSWORD)

    const longPassword = 'p'.repeat(280)
    const longAccount = account({ password: longPassword })
    assert.equal((await adapter.login(longAccount)).ok, true)
    assert.equal(captured.password_encrypted.split('.')[0], 'v2')
    const [, encryptedKey, iv, encryptedPassword] = captured.password_encrypted.split('.')
    const aesKey = privateDecrypt({ key: pair.privateKey, padding: constants.RSA_PKCS1_OAEP_PADDING,
      oaepHash: 'sha256', oaepLabel: Buffer.from('password-v2') }, Buffer.from(encryptedKey, 'base64'))
    const payload = Buffer.from(encryptedPassword, 'base64')
    const decipher = createDecipheriv('aes-256-gcm', aesKey, Buffer.from(iv, 'base64'))
    decipher.setAAD(Buffer.from('password-v2:test-kid'))
    decipher.setAuthTag(payload.subarray(payload.length - 16))
    const decoded = Buffer.concat([decipher.update(payload.subarray(0, payload.length - 16)), decipher.final()])
    assert.equal(decoded.toString('utf8'), longPassword)
  })

  await test('登录失败不回显站点原始错误或测试凭据', async () => {
    routes['POST /api/user/login'] = { status: 401, body: { success: false, message: SECRET } }
    const result = await adapter.login(account())
    assert.equal(result.ok, false)
    assert.doesNotMatch(result.msg, new RegExp(SECRET))
    assert.doesNotMatch(logs.join('\n'), new RegExp(SECRET))
    assert.doesNotMatch(logs.join('\n'), new RegExp(PASSWORD))
  })

  replies = []
  await test('群聊完整邮箱指令被阻止，不向站点发送凭据', async () => {
    replies = []
    const c = core({ isGroup: true, group_id: 123, msg: `#中转添加邮箱 ${PROFILE} ${EMAIL} ${PASSWORD}` })
    assert.equal(await c.addEmail(), true)
    assert.match(replies.join('\n'), /不要在群里发送密码/)
    assert.equal(calls.some(c => c.key === 'POST /api/user/login'), false)
  })

  await test('群里只发 OpenAstra 地址时引导私聊，不探测成其他站点', async () => {
    replies = []
    const c = core({ isGroup: true, group_id: 124, msg: `#中转添加 ${PROFILE}` })
    assert.equal(await c.add(), true)
    assert.match(replies.join('\n'), /邮箱 登录密码/)
    assert.match(replies.join('\n'), /敏感信息不要发在群里/)
    assert.equal(calls.length, 0)
    disposeBinds()
  })

  console.log(`Passed ${passed} OpenAstra tests`)
  completed = true
} finally {
  disposeBinds?.()
  global.fetch = realFetch
}
if (completed) process.exit(0)
