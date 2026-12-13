/** 仅使用模拟请求和独立临时目录，不读写插件账号。 */
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { installHost } from '../host/index.js'
import { DEFAULT_CONFIG } from '../models/config.js'
import { shouldScheduleAccount } from '../models/checkin-policy.js'
import { getEntry } from '../models/store.js'
import { normalizeBaseUrl } from '../models/adapters/index.js'
import { checkinAccount } from '../models/executor.js'
import { RelayCheckinCore, disposeBinds } from '../apps/checkin.js'

const host = 'gogo.aiqingxiang.xyz'
const base = `https://${host}`
const email = 'mock@example.invalid'
const password = 'FAKE_PASSWORD'
const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'relay-qingxiang-'))
const cfg = structuredClone(DEFAULT_CONFIG)
cfg.security.allowedPrivateHosts = [host]
cfg.request.retry = 0
cfg.browser.enable = false
const logs = []
const log = (...args) => logs.push(args.join(' '))
installHost({ dataDir, getConfig: () => cfg, renderTemplate: async () => false,
  logger: { info: log, warn: log, error: log }, defaultSelfId: () => '10000' })
const e = { user_id: 10001, self_id: 10000, isMaster: true, isGroup: false }
const core = new RelayCheckinCore({ e, reply: async text => log(text) })
const original = global.fetch
const ok = data => Response.json({ code: 0, data })
const tokens = { access_token: 'fake-access', refresh_token: 'fake-refresh', expires_in: 86400 }
let signed = false, extra = {}, posts = 0, loginCount = 0, refreshCount = 0, badLogin = false
let claim = () => {
  signed = true
  return ok({ already_checked_in: false, reward_amount: 3.5, koi_win: { won: true, amount: 2 } })
}
const unexpected = []
global.fetch = async (url, opts) => {
  const route = `${opts.method} ${new URL(url).pathname}`
  if (new URL(url).origin !== base) unexpected.push(url)
  switch (route) {
    case 'GET /api/v1/settings/public': return ok({ registration_enabled: true, turnstile_enabled: false })
    case 'POST /api/v1/auth/login':
      loginCount++
      assert.deepEqual(JSON.parse(opts.body), { email, password })
      return badLogin ? Response.json({ code: 1, message: password }, { status: 401 }) : ok({ ...tokens, user: { id: 42 } })
    case 'POST /api/v1/auth/refresh':
      refreshCount++
      assert.deepEqual(JSON.parse(opts.body), { refresh_token: tokens.refresh_token })
      return ok({ ...tokens, refresh_token: 'fake-next' })
    case 'GET /api/v1/auth/me': return ok({ id: 42, username: 'mock', balance: signed ? 13.5 : 10 })
    case 'GET /api/v1/check-in/status':
      return ok({ enabled: true, checked_in_today: signed, today_reward: signed ? 3.5 : 99, ...extra })
    case 'POST /api/v1/check-in':
      posts++
      if (opts.body != null || opts.headers.Authorization !== `Bearer ${tokens.access_token}`) unexpected.push('领取请求不符合页面协议')
      return claim()
    default: unexpected.push(route); throw new Error('意外请求')
  }
}
try {
  for (const input of [host, base, base + '/check-in', host + '/check-in/']) assert.equal(normalizeBaseUrl(input), base)
  for (const input of [base + '/dashboard', base + '/check-in?x=1', base + '.example/check-in', `http://${host}/check-in`, `https://foo@${host}/check-in`]) {
    assert.throws(() => normalizeBaseUrl(input))
  }
  e.msg = `#中转添加 ${base}/check-in`
  await core.add()
  assert.match(logs.at(-1), /邮箱 登录密码/)
  e.msg = `${email} ${password}`
  await core.bindCredentials()
  const stored = getEntry(e).accounts[0]
  assert.equal(stored.baseUrl, base)
  assert.equal(stored.siteUserId, 42)
  assert.equal(stored.lastCheckinConfirmed, true)
  assert.equal(stored.lastBalance, '$13.50')
  assert.equal(shouldScheduleAccount(stored), true)
  assert.equal(shouldScheduleAccount(stored, { siteOnly: true }), false)
  assert.equal(loginCount, 1)
  assert.equal(posts, 1)
  stored.tokenExpiresAt = 1
  const already = await checkinAccount(stored)
  assert.equal(already.status, 'already')
  assert.equal(already.award, '今日 +$3.50')
  assert.equal(refreshCount, 1)
  assert.equal(JSON.parse(fs.readFileSync(path.join(dataDir, 'accounts.json')))['u:10001'].accounts[0].token, 'fake-next')
  signed = false
  for (extra of [{ enabled: false }, { enabled: null }, { checked_in_today: 'false' }]) {
    assert.equal((await checkinAccount(stored)).status, 'fail')
  }
  assert.equal(posts, 1)
  extra = {}
  const fresh = await checkinAccount(stored)
  assert.equal(fresh.award, '+$3.50')
  assert.match(fresh.msg, /锦鲤奖励 \$2.00/)
  signed = false
  claim = () => { signed = true; throw new Error(password) }
  const recovered = await checkinAccount(stored)
  assert.equal(recovered.status, 'ok')
  assert.equal(recovered.award, '+$3.50')
  assert.equal(posts, 3)
  signed = false
  for (const reply of [() => ok({}), () => ok({ reward_amount: null }), () => Response.json({ code: 500, message: password }, { status: 500 })]) {
    claim = reply
    const a = { ...stored, lastCheckinAt: null }
    assert.equal((await checkinAccount(a)).status, 'unknown')
    assert.equal(a.lastCheckinAt, null)
  }
  claim = () => Response.json({ code: 'UNAUTHORIZED' }, { status: 401 })
  assert.equal((await checkinAccount(stored)).status, 'fail')
  assert.equal(posts, 7)
  badLogin = true
  e.msg = `#中转添加邮箱 ${host} ${email} ${password}`
  await core.addEmail()
  assert.match(logs.at(-1), /登录失败/)
  e.isGroup = true
  await core.addEmail()
  assert.match(logs.at(-1), /私聊/)
  assert.equal(loginCount, 2)
  assert.deepEqual(unexpected, [])
  assert.ok(!logs.join('\n').includes(password))
  console.log('PASS 轻享AI 邮箱绑定、首签、定时筛选、自动续期、奖励与异常复核（模拟）')
} finally {
  disposeBinds()
  global.fetch = original
  fs.rmSync(dataDir, { recursive: true })
}
