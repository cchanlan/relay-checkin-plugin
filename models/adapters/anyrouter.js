import { request, parseUserInfo, parseCheckinResult, deriveAwardQuota } from './common.js'
import { fetchWafCookies } from '../browser.js'
import { getConfig } from '../config.js'
import { logger } from '../../host/index.js'
import { isNewApiAnyRouterSite, ANYROUTER_AUTH_HINT, ANYROUTER_TOKEN_HINT } from '../anyrouter-policy.js'

const WAF_MSG = '站点拦截未放行，请稍后重试'

/**
 * WAF cookie 缓存（host -> { cookieHeader, at }）：
 * 阿里云 WAF 的 acw_sc__v2 有效期较长，缓存后多数签到无需再开浏览器
 */
const wafCache = new Map()
const WAF_TTL = 25 * 60 * 1000

function cookieHeaderForAccount(account, wafCookieHeader = '') {
  const session = String(account?.token || '').trim()
  const wafCookies = String(wafCookieHeader || '')
    .split(';')
    .map(part => part.trim())
    .filter(Boolean)
    .filter(part => !/^session\s*=/i.test(part))
  return [`session=${session}`, ...wafCookies].filter(Boolean).join('; ')
}

function getCached(host) {
  const c = wafCache.get(host)
  if (c && Date.now() - c.at < WAF_TTL) return c.cookieHeader
  wafCache.delete(host)
  return null
}

/**
 * AnyRouter：官方 anyrouter.top 为 New API 访问令牌 + /api/user/checkin。
 * 未迁移镜像保留 session Cookie + New-Api-User + /api/user/sign_in。
 * 两种协议均保留按需取 WAF cookie 的能力，但访问令牌不会注入 session。
 * 参考：dctx-team/Regular-inspection、millylee/anyrouter-check-in
 */
export default {
  type: 'anyrouter',
  label: 'AnyRouter',

  buildHeaders(account, cookieHeader = null) {
    if (isNewApiAnyRouterSite(account)) {
      const headers = {
        Authorization: `Bearer ${account.token}`,
        'Content-Type': 'application/json'
      }
      if (account.siteUserId) headers['New-Api-User'] = String(account.siteUserId)
      // Never turn an access token into a session cookie, even after WAF verification.
      const wafCookies = String(cookieHeader || '').split(';').map(s => s.trim())
        .filter(s => s && !/^session\s*=/i.test(s))
      if (wafCookies.length) headers.Cookie = wafCookies.join('; ')
      return headers
    }
    return {
      // WAF cookie 可按 host 缓存，但 session 必须始终来自当前账号，
      // 防止多个用户先后绑定同一站点时串用第一个人的会话。
      Cookie: cookieHeaderForAccount(account, cookieHeader),
      'New-Api-User': String(account.siteUserId ?? ''),
      'X-Requested-With': 'XMLHttpRequest',
      'Content-Type': 'application/json'
    }
  },

  /**
   * 取可用的 WAF cookie：优先用缓存，失效则开浏览器重新获取
   * @returns {Promise<{ok: true, cookieHeader: string}|{ok: false, msg: string}>}
   */
  async ensureCookies(account, { forceRefresh = false } = {}) {
    const host = new URL(account.baseUrl).hostname
    if (!forceRefresh) {
      const cached = getCached(host)
      if (cached) return { ok: true, cookieHeader: cached }
    }
    if (!getConfig().browser.enable) {
      return { ok: false, msg: '浏览器方案未启用，请主人把配置里的 browser.enable 打开' }
    }
    const res = await fetchWafCookies(account, { sessionCookie: !isNewApiAnyRouterSite(account) })
    if (res.wafBlocked || !res.cookieHeader) return { ok: false, msg: WAF_MSG }
    wafCache.set(host, { cookieHeader: res.cookieHeader, at: Date.now() })
    return { ok: true, cookieHeader: res.cookieHeader }
  },

  /**
   * 带 WAF cookie 请求接口。GET 被 WAF 拦回时可刷新 cookie 重试一次；
   * POST 不重发，避免首次已成功但响应丢失时发生重复签到。
   * @returns {Promise<{status: number, json: object|null}|{failed: string}>}
   */
  async apiCall(account, path, method = 'GET', { allowBrowser = true } = {}) {
    if (isNewApiAnyRouterSite(account)) {
      if (account.authMode !== 'token') return { failed: ANYROUTER_AUTH_HINT }
      const host = new URL(account.baseUrl).hostname
      const call = cookieHeader => request(`${account.baseUrl}${path}`, {
        method,
        headers: this.buildHeaders(account, cookieHeader),
        maxRetry: 0,
        retryBeforeSend: false,
        sensitive: true
      })
      const res = await call(getCached(host))
      if (res.json) return res
      // Only read requests may refresh WAF cookies and retry. A POST is never replayed.
      if (String(method).toUpperCase() !== 'GET') {
        return { failed: `签到响应未确认 (HTTP ${res.status})`, uncertain: true }
      }
      if (!allowBrowser) return { failed: '余额查询需要网页验证，本次不打开浏览器' }
      const cookies = await this.ensureCookies(account, { forceRefresh: true })
      if (!cookies.ok) return { failed: cookies.msg }
      const retried = await call(cookies.cookieHeader)
      return retried.json ? retried : { failed: WAF_MSG }
    }
    const attempts = String(method).toUpperCase() === 'GET' ? 2 : 1
    for (let attempt = 0; attempt < attempts; attempt++) {
      const c = await this.ensureCookies(account, { forceRefresh: attempt > 0 })
      if (!c.ok) return { failed: c.msg }
      const res = await request(`${account.baseUrl}${path}`, {
        method,
        headers: this.buildHeaders(account, c.cookieHeader)
      })
      // 拿到 JSON 说明已穿过 WAF；非 JSON 多为拦截页，刷新 cookie 再试
      if (res.json) return res
      if (attempt + 1 < attempts) {
        logger.info(`[relay-checkin-plugin] anyrouter ${path} 返回非 JSON (HTTP ${res.status})，刷新 WAF cookie 重试`)
      } else {
        return {
          failed: `接口未返回有效数据 (HTTP ${res.status})`,
          uncertain: String(method).toUpperCase() === 'POST'
        }
      }
    }
    return { failed: WAF_MSG }
  },

  /**
   * 一次流程完成签到 + 用户信息查询（executor 优先调用）
   */
  async checkinWithInfo(account) {
    if (isNewApiAnyRouterSite(account)) return await this.newApiCheckinWithInfo(account)
    logger.info(`[relay-checkin-plugin] anyrouter 开始签到: ${account.name}`)
    const signPath = account.signPath || '/api/user/sign_in'
    // 先用只读请求验证/刷新 WAF cookie，同时记录余额供奖励兜底计算。
    const before = await this.apiCall(account, '/api/user/self')
    const beforeInfo = before.failed ? { ok: false, msg: before.failed } : parseUserInfo(before.json)
    let sign
    try {
      sign = await this.apiCall(account, signPath, 'POST')
    } catch (err) {
      sign = { failed: err.message, uncertain: true }
    }
    const self = await this.apiCall(account, '/api/user/self')
    const info = self.failed ? { ok: false, msg: self.failed } : parseUserInfo(self.json)
    const derivedAward = deriveAwardQuota(beforeInfo, info)
    let checkin
    if (sign.failed) {
      checkin = derivedAward != null
        ? { ok: true, already: false, confirmed: true, awardQuota: derivedAward, statusTextOverride: '余额复核成功', msg: '' }
        : { ok: false, already: false, uncertain: sign.uncertain, msg: sign.failed }
    } else {
      checkin = parseCheckinResult(sign.status, sign.json, sign)
      if (checkin.ok && !checkin.already && checkin.awardQuota == null && derivedAward != null) {
        checkin.awardQuota = derivedAward
      }
    }
    return { checkin, info }
  },

  getCheckinPath(account) {
    if (isNewApiAnyRouterSite(account)) {
      // The old default may have been persisted as signPath; do not resurrect it after migration.
      return account.signPath && account.signPath !== '/api/user/sign_in'
        ? account.signPath : '/api/user/checkin'
    }
    return account.signPath || '/api/user/sign_in'
  },

  parseNewApiInfo(res) {
    if (res.failed) return { ok: false, msg: res.failed }
    if ([401, 403].includes(res.status) || !res.json?.success) {
      return { ok: false, msg: [401, 403].includes(res.status)
        ? ANYROUTER_TOKEN_HINT : `用户信息查询失败 (HTTP ${res.status})` }
    }
    return parseUserInfo(res.json)
  },

  async getCheckinStatus(account) {
    if (!isNewApiAnyRouterSite(account)) return { supported: false }
    if (account.authMode !== 'token') return { supported: true, ok: false, msg: ANYROUTER_AUTH_HINT }
    const now = new Date()
    const month = `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, '0')}`
    const today = `${month}-${String(now.getDate()).padStart(2, '0')}`
    const path = this.getCheckinPath(account)
    const sep = path.includes('?') ? '&' : '?'
    const res = await this.apiCall(account, `${path}${sep}month=${month}`)
    if (res.failed) return { supported: true, ok: false, msg: res.failed }
    if ([401, 403].includes(res.status)) return { supported: true, ok: false, msg: ANYROUTER_TOKEN_HINT }
    const stats = res.json?.data?.stats
    if (!res.json?.success || typeof stats?.checked_in_today !== 'boolean') {
      return { supported: true, ok: false, msg: `签到状态查询失败 (HTTP ${res.status})，请检查访问令牌的签到权限` }
    }
    const record = Array.isArray(stats.records) ? stats.records.find(r => r?.checkin_date === today) : null
    return { supported: true, ok: true, checked: stats.checked_in_today, awardQuota: record?.quota_awarded ?? null }
  },

  async newApiCheckinWithInfo(account) {
    if (account.authMode !== 'token') {
      return { checkin: { ok: false, already: false, msg: ANYROUTER_AUTH_HINT }, info: { ok: false, msg: ANYROUTER_AUTH_HINT } }
    }
    const beforeInfo = this.parseNewApiInfo(await this.apiCall(account, '/api/user/self'))
    // Never send a write after authentication failure or an unreadable check-in state.
    if (!beforeInfo.ok) return { checkin: { ok: false, already: false, msg: beforeInfo.msg }, info: beforeInfo }
    const state = await this.getCheckinStatus(account)
    if (!state.ok) return { checkin: { ok: false, already: false, msg: state.msg }, info: beforeInfo }
    if (state.checked) return { checkin: { ok: true, already: true, confirmed: true, awardQuota: state.awardQuota, msg: '' }, info: beforeInfo }
    let sign
    try {
      sign = await this.apiCall(account, this.getCheckinPath(account), 'POST')
    } catch {
      sign = { failed: '签到响应未确认，请在站点个人资料页核实今日状态', uncertain: true }
    }
    let checkin = sign.failed
      ? { ok: false, already: false, uncertain: sign.uncertain, msg: sign.failed }
      : parseCheckinResult(sign.status, sign.json, sign)
    if ([401, 403].includes(sign.status)) checkin = { ok: false, already: false, msg: ANYROUTER_TOKEN_HINT }
    // A lost POST response is reconciled only by a read; balance changes alone are not proof.
    if (checkin.uncertain) {
      let afterStatus
      try { afterStatus = await this.getCheckinStatus(account) } catch { afterStatus = null }
      if (afterStatus?.ok && afterStatus.checked) {
        checkin = { ok: true, already: false, confirmed: true, awardQuota: afterStatus.awardQuota, statusTextOverride: '状态复核成功', msg: '' }
      }
    }
    let info
    try { info = this.parseNewApiInfo(await this.apiCall(account, '/api/user/self')) } catch { info = { ok: false, msg: '余额查询失败' } }
    const award = deriveAwardQuota(beforeInfo, info)
    if (checkin.ok && !checkin.already && checkin.awardQuota == null && award != null) checkin.awardQuota = award
    return { checkin, info }
  },

  async checkin(account) {
    const { checkin } = await this.checkinWithInfo(account)
    return checkin
  },

  async userInfo(account, { allowBrowser = true } = {}) {
    if (isNewApiAnyRouterSite(account)) {
      return this.parseNewApiInfo(await this.apiCall(account, '/api/user/self', 'GET', { allowBrowser }))
    }
    const fallback = allowBrowser ? '走浏览器取 WAF cookie' : '本次不打开浏览器'
    // 先快速试一次纯 HTTP（个别镜像站无 WAF，或缓存 cookie 已够用）
    const cached = getCached(new URL(account.baseUrl).hostname)
    try {
      const { status, json } = await request(`${account.baseUrl}/api/user/self`, {
        headers: this.buildHeaders(account, cached),
        timeoutMs: 8000,
        maxRetry: 0
      })
      if (json?.success) return parseUserInfo(json)
      logger.info(`[relay-checkin-plugin] anyrouter 纯 HTTP 探测未通过 (HTTP ${status}${json ? `, message=${json.message || '无'}` : ', 非 JSON 响应'})，${fallback}`)
    } catch (err) {
      logger.info(`[relay-checkin-plugin] anyrouter 纯 HTTP 探测失败（${err.message}），${fallback}`)
    }

    if (!allowBrowser) return { ok: false, msg: '余额查询需要网页验证，本次不打开浏览器' }
    const res = await this.apiCall(account, '/api/user/self')
    if (res.failed) return { ok: false, msg: res.failed }
    return parseUserInfo(res.json)
  }
}
