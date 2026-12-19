import {
  constants,
  createCipheriv,
  createPublicKey,
  publicEncrypt,
  randomBytes
} from 'node:crypto'
import { request, parseUserInfo } from './common.js'
import { persist } from '../store.js'
import { sub2apiLogin } from '../browser.js'
import { logger } from '../../host/index.js'
import newapi from './newapi.js'

const AUTH_API = '/api/user/auth'
const ACCESS_MARGIN_MS = 60 * 1000
const CHECKIN_MARGIN_MS = 3 * 60 * 1000

function responseData(res) {
  return res?.json?.data && typeof res.json.data === 'object' ? res.json.data : null
}

function validBundle(bundle) {
  const expiresAt = Number(bundle?.access_expires_at)
  const expiresAtMs = expiresAt > 1e12 ? expiresAt : expiresAt * 1000
  return Boolean(bundle && typeof bundle.access_token === 'string' && bundle.access_token
    && Number.isFinite(expiresAtMs) && expiresAtMs > Date.now()
    && bundle.session && typeof bundle.session.sid === 'string' && bundle.session.sid
    && Number.isInteger(Number(bundle.user?.id)) && Number(bundle.user.id) > 0)
}

function mergeSetCookies(current, setCookies = []) {
  const jar = new Map()
  for (const pair of String(current || '').split(/;\s*/)) {
    const i = pair.indexOf('=')
    if (i > 0) jar.set(pair.slice(0, i).trim(), pair.slice(i + 1).trim())
  }
  for (const raw of Array.isArray(setCookies) ? setCookies : [setCookies]) {
    const text = String(raw || '')
    const pair = text.split(';', 1)[0].trim()
    const i = pair.indexOf('=')
    if (i <= 0) continue
    const name = pair.slice(0, i).trim()
    const value = pair.slice(i + 1).trim()
    const expires = /(?:^|;)\s*max-age\s*=\s*0(?:;|$)/i.test(text)
      || /(?:^|;)\s*expires\s*=\s*(?:thu,\s*01 jan 1970|thu,\s*01 jan 1970 00:00:00 gmt)/i.test(text)
    if (!value || expires) jar.delete(name)
    else jar.set(name, value)
  }
  return [...jar].map(([name, value]) => `${name}=${value}`).join('; ')
}

function persistRotation(account) {
  try { persist() } catch (err) {
    // A successful refresh rotates the server-side cookie; keep the operational
    // error visible without ever logging the cookie or password.
    logger.error(`[relay-checkin-plugin] ${account.name} 登录态轮换后落盘失败：${err?.message || err}`)
  }
}

function applyBundle(account, bundle, setCookies = [], { save = false } = {}) {
  if (!validBundle(bundle)) return false
  account.token = bundle.access_token
  const expiresAt = Number(bundle.access_expires_at)
  account.tokenExpiresAt = expiresAt > 1e12 ? expiresAt : expiresAt * 1000
  account.authSessionId = bundle.session.sid
  account.siteUserId = Number(bundle.user.id)
  if (bundle.user.username) account.username = String(bundle.user.username)
  const cookie = mergeSetCookies(account.authCookie, setCookies)
  if (cookie) account.authCookie = cookie
  if (save) persistRotation(account)
  return true
}

function authHeaders(account, extra = {}) {
  const headers = {
    Origin: account.baseUrl,
    Referer: `${account.baseUrl}/sign-in`,
    'X-Requested-With': 'XMLHttpRequest',
    ...extra
  }
  if (account.authCookie) headers.Cookie = account.authCookie
  return headers
}

async function loadPublicSettings(account) {
  const res = await request(`${account.baseUrl}/api/status`, { sensitive: true })
  const data = responseData(res)
  if (res.status !== 200 || res.json?.success !== true || !data) {
    return { ok: false, msg: '读取 OpenAstra 登录设置失败，请稍后重试' }
  }
  if (data.password_login_enabled !== true) {
    return { ok: false, msg: 'OpenAstra 已关闭邮箱密码登录，请联系站点确认其他登录方式' }
  }
  return { ok: true, data }
}

async function encryptPassword(account) {
  const res = await request(`${account.baseUrl}/api/user/login/encryption-key`, { sensitive: true })
  const data = responseData(res)
  if (res.status !== 200 || !res.json?.success || !data?.kid || !data?.public_key) {
    return { ok: false, msg: 'OpenAstra 密码加密设置读取失败，请稍后重试' }
  }

  try {
    const key = createPublicKey(data.public_key)
    const bytes = Buffer.from(String(account.password), 'utf8')
    const modulusBytes = Math.floor(Number(key.asymmetricKeyDetails?.modulusLength || 0) / 8)
    const maxRsaBytes = modulusBytes - 66 // RSA-OAEP with SHA-256
    if (modulusBytes > 0 && bytes.length <= maxRsaBytes) {
      return {
        ok: true,
        body: {
          password_encrypted: publicEncrypt({
            key,
            padding: constants.RSA_PKCS1_OAEP_PADDING,
            oaepHash: 'sha256'
          }, bytes).toString('base64'),
          encryption_key_id: data.kid
        }
      }
    }

    if (modulusBytes <= 0) return { ok: false, msg: 'OpenAstra 密码加密公钥格式不受支持' }
    const aesKey = randomBytes(32)
    const iv = randomBytes(12)
    const encryptedKey = publicEncrypt({
      key,
      padding: constants.RSA_PKCS1_OAEP_PADDING,
      oaepHash: 'sha256',
      oaepLabel: Buffer.from('password-v2')
    }, aesKey)
    const cipher = createCipheriv('aes-256-gcm', aesKey, iv)
    cipher.setAAD(Buffer.from(`password-v2:${data.kid}`))
    const encryptedPassword = Buffer.concat([
      cipher.update(bytes), cipher.final(), cipher.getAuthTag()
    ])
    return {
      ok: true,
      body: {
        password_encrypted: [
          'v2', encryptedKey.toString('base64'), iv.toString('base64'), encryptedPassword.toString('base64')
        ].join('.'),
        encryption_key_id: data.kid
      }
    }
  } catch {
    return { ok: false, msg: 'OpenAstra 密码加密失败，请稍后重试' }
  }
}

async function login(account, settings = null) {
  if (!String(account.loginEmail || '').trim() || !String(account.password || '')) {
    return { ok: false, msg: '请先补齐 OpenAstra 邮箱和登录密码' }
  }
  const publicSettings = settings ? { ok: true, data: settings } : await loadPublicSettings(account)
  if (!publicSettings.ok) return publicSettings
  const config = publicSettings.data

  let passwordFields = { password: String(account.password) }
  if (config.password_login_encryption_enabled === true) {
    const encrypted = await encryptPassword(account)
    if (!encrypted.ok) return encrypted
    passwordFields = encrypted.body
  }

  let turnstile = ''
  if (config.turnstile_check === true) {
    const siteKey = String(config.turnstile_site_key || '')
    if (!siteKey) return { ok: false, msg: 'OpenAstra 登录要求人机验证，但站点未提供验证密钥' }
    const solved = await sub2apiLogin(account, { siteKey, tokenOnly: true })
    if (!solved.ok || !solved.turnstileToken) {
      return { ok: false, msg: solved.msg || 'OpenAstra 登录人机验证未完成，请稍后重试' }
    }
    turnstile = solved.turnstileToken
  }

  const url = `${account.baseUrl}/api/user/login?turnstile=${encodeURIComponent(turnstile)}`
  const res = await request(url, {
    method: 'POST',
    headers: authHeaders({ ...account, authCookie: '' }),
    body: { username: String(account.loginEmail).trim(), ...passwordFields },
    sensitive: true
  })
  const data = responseData(res)
  if (res.status !== 200 || res.json?.success !== true || !validBundle(data)) {
    if (data?.flow_token || data?.requires_2fa || res.json?.requires_2fa) {
      return { ok: false, msg: 'OpenAstra 账号需要两步验证，当前暂不支持自动登录' }
    }
    const message = String(res.json?.message || res.json?.msg || '')
    if (/turnstile|人机验证|captcha/i.test(message)) {
      return { ok: false, msg: 'OpenAstra 登录人机验证未通过，请稍后重试' }
    }
    if (res.status === 401 || res.status === 403) {
      return { ok: false, msg: 'OpenAstra 邮箱或密码错误，或登录验证未通过' }
    }
    return { ok: false, msg: `OpenAstra 登录失败（HTTP ${res.status}），请稍后重试` }
  }
  if (!applyBundle(account, data, res.setCookies)) {
    return { ok: false, msg: 'OpenAstra 登录成功，但返回的登录态不完整，请稍后重试' }
  }
  return { ok: true }
}

async function refresh(account) {
  if (!account.authCookie || !account.authSessionId) return { ok: false, relogin: true }
  const res = await request(`${account.baseUrl}${AUTH_API}/refresh`, {
    method: 'POST',
    headers: authHeaders(account, { 'X-Auth-Session': account.authSessionId }),
    sensitive: true
  })
  const data = responseData(res)
  const nextCookie = mergeSetCookies(account.authCookie, res.setCookies)
  if (res.status === 200 && res.json?.success === true && validBundle(data)) {
    applyBundle(account, data, res.setCookies, { save: true })
    return { ok: true }
  }
  if (nextCookie !== account.authCookie) {
    account.authCookie = nextCookie
    persistRotation(account)
  }
  const code = String(res.json?.code || data?.code || '')
  return {
    ok: false,
    relogin: res.status === 401 || (res.status === 409 && code === 'AUTH_SESSION_MISMATCH'),
    msg: res.status === 503 ? 'OpenAstra 登录态刷新暂时不可用，请稍后重试' : ''
  }
}

async function ensureAccess(account, minValidityMs = ACCESS_MARGIN_MS) {
  const expiresAt = Number(account.tokenExpiresAt || 0)
  if (account.token && expiresAt > Date.now() + minValidityMs) return { ok: true }

  if (account.authCookie && account.authSessionId) {
    const renewed = await refresh(account)
    if (renewed.ok) return renewed
    if (!renewed.relogin) {
      return { ok: false, msg: renewed.msg || 'OpenAstra 登录态刷新失败，请稍后重试' }
    }
  }
  return await login(account)
}

const adapter = {
  type: 'openastra',
  label: 'OpenAstra',
  compareBalance: true,

  buildHeaders(account) {
    return newapi.buildHeaders(account)
  },

  async login(account) {
    return await login(account)
  },

  async userInfo(account) {
    const auth = await ensureAccess(account)
    if (!auth.ok) return { ok: false, msg: auth.msg }
    const info = await newapi.userInfo(account)
    if (info?.ok) {
      if (info.siteUserId != null) account.siteUserId = info.siteUserId
      if (info.username) account.username = info.username
    }
    return info
  },

  async getCheckinStatus(account) {
    const auth = await ensureAccess(account)
    if (!auth.ok) return { supported: true, ok: false, msg: auth.msg }
    return await newapi.getCheckinStatus(account)
  },

  async checkin(account) {
    const auth = await ensureAccess(account, CHECKIN_MARGIN_MS)
    if (!auth.ok) return { ok: false, already: false, msg: auth.msg }
    return await newapi.checkin(account)
  }
}

export default adapter