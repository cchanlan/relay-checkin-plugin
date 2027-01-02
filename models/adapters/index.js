import newapi from './newapi.js'
import veloera from './veloera.js'
import generic from './generic.js'
import agentrouter from './agentrouter.js'
import anyrouter from './anyrouter.js'
import sub2api from './sub2api.js'
import mint from './mint.js'
import apikeycasa from './apikeycasa.js'
import openastra from './openastra.js'
import { OPENMINDS_ORIGIN, isOpenMinds, APIFULI_ORIGIN, isApifuli, QINGXIANG_ORIGIN, isOpenAstraSite, isQingxiang, OPENASTRA_ORIGIN, YT8_ORIGIN, isYt8, AJAXWS_ORIGIN, isAjaxws } from '../checkin-policy.js'
import { request } from './common.js'
import { normalizeAndValidateBaseUrl } from '../url-security.js'
import { isApikeyCasaHost, isApikeyCasaSite, APIKEY_CASA_AUTH_HINT } from '../apikeycasa-policy.js'
import { bindingRestrictionForSite as casaBindingRestriction } from '../apikeycasa-policy.js'
import { isNewApiAnyRouterHost, isNewApiAnyRouterSite, anyRouterBindingRestriction, ANYROUTER_AUTH_HINT } from '../anyrouter-policy.js'
export { isApikeyCasaHost, isApikeyCasaSite, APIKEY_CASA_AUTH_HINT } from '../apikeycasa-policy.js'
export { isNewApiAnyRouterHost, isNewApiAnyRouterSite, ANYROUTER_AUTH_HINT } from '../anyrouter-policy.js'

export function bindingRestrictionForSite(site, kind) {
  if (isOpenMinds(site) && kind !== 'email') return `OpenMinds 请使用邮箱密码登录：#中转添加邮箱 ${OPENMINDS_ORIGIN}，按提示私聊补发邮箱和登录密码`
  if (isApifuli(site) && kind !== 'email') return `AI福利站请使用邮箱密码登录：#中转添加邮箱 ${APIFULI_ORIGIN}，按提示私聊补发邮箱和登录密码`
  if (isQingxiang(site) && kind === 'cookie') return `轻享AI 请私聊发送 #中转添加邮箱 ${QINGXIANG_ORIGIN}，按提示补发邮箱和登录密码`
  if (isOpenAstraSite(site) && kind !== 'email') return `OpenAstra 请使用邮箱密码登录：#中转添加邮箱 ${OPENASTRA_ORIGIN}，按提示私聊补发邮箱和登录密码`
  if (isAjaxws(site) && (kind === 'token' || kind === 'cookie')) return `bytejump 请使用邮箱密码登录：#中转添加邮箱 ${AJAXWS_ORIGIN}，按提示私聊补发邮箱和登录密码`
  if (isYt8(site) && (kind === 'token' || kind === 'cookie')) return `羊驼中转站请使用邮箱密码登录：#中转添加邮箱 ${YT8_ORIGIN}，按提示私聊补发邮箱和登录密码`
  return anyRouterBindingRestriction(site, kind) || casaBindingRestriction(site, kind)
}

const adapters = { newapi, veloera, generic, agentrouter, anyrouter, sub2api, mint, apikeycasa, openastra }

export function getAdapter(type) {
  return adapters[type] || newapi
}

const restrictedApikeyCasa = {
  type: 'apikeycasa',
  async userInfo() { return { ok: false, msg: APIKEY_CASA_AUTH_HINT } },
  async getCheckinStatus() { return { supported: true, ok: false, msg: APIKEY_CASA_AUTH_HINT } },
  async checkin() { return { ok: false, already: false, msg: APIKEY_CASA_AUTH_HINT } }
}

/** 旧错误类型不能继续邮箱登录/续期或探测通用签到；保留条目，明确要求重绑。 */
export function getAccountAdapter(account) {
  // Preserve saved rows, but route both old session and newly bound token rows through the migrated adapter.
  if (account?.type === 'openastra') return openastra
  if (isNewApiAnyRouterSite(account)) return anyrouter
  if (isApikeyCasaSite(account)) {
    return account.type === 'apikeycasa' && (!account.authMode || ['token', 'email'].includes(account.authMode))
      ? apikeycasa : restrictedApikeyCasa
  }
  return getAdapter(account.type)
}

/**
 * Cookie 方式添加时按域名选择适配器
 * AgentRouter 官方域名：agentrouter.org 及 *.air-outer.com（如 ps.air-outer.com）
 * 薄荷公益站：up.x666.me（linux.do OAuth，只认 auth_token cookie）
 */
export function cookieTypeForHost(host) {
  if (/agentrouter|air-outer/i.test(host)) return 'agentrouter'
  if (/anyrouter/i.test(host)) return 'anyrouter'
  if (isMintHost(host)) return 'mint'
  return 'generic'
}

/**
 * 薄荷站域名判断。主站 up.x666.me 是签到面板；x666.me 是它的 api 站，
 * 两者共用同一套 auth_token，用户贴进来的地址以面板域名为主。
 */
export function isMintHost(host) {
  return /(^|\.)x666\.me$/i.test(String(host || ''))
}

/**
 * 需要专用凭据流程的站点：令牌入口不能正确完成 AnyRouter/AgentRouter 绑定。
 * 薄荷没有令牌与邮箱密码登录，只认 auth_token cookie，走令牌入口必然失败；
 * apikey.casa 的令牌入口保留专用验证，邮箱入口独立登录；普通 new-api/Veloera 返回 null，继续自动探测。
 */
export function preferredBindingForHost(host) {
  if (isOpenMinds({ host }) || isApifuli({ host }) || isOpenAstraSite({ host }) || isYt8({ host }) || isAjaxws({ host })) return 'email'
  if (isApikeyCasaSite({ host }) || isNewApiAnyRouterHost(host)) return 'token'
  const type = cookieTypeForHost(host)
  if (type === 'anyrouter') return 'cookie'
  if (type === 'agentrouter') return 'email'
  if (type === 'mint') return 'cookie'
  return null
}

/**
 * 规范化站点地址：去尾部斜杠、补 https://
 */
export function normalizeBaseUrl(input) {
  // 仅将已知站点的个人页地址归一到根地址，其他站点仍保留根路径安全限制。
  const text = String(input || '').trim()
  const page = text.replace(/^https:\/\//i, '').replace(/\/$/, '')
  if (`https://${page}` === `${QINGXIANG_ORIGIN}/check-in`) input = QINGXIANG_ORIGIN
  if (`https://${page}`.toLowerCase() === `${OPENASTRA_ORIGIN}/profile`.toLowerCase()) input = OPENASTRA_ORIGIN
  if (`https://${page}`.toLowerCase() === `${APIFULI_ORIGIN}/checkin`) input = APIFULI_ORIGIN
  if (`https://${page}`.toLowerCase() === `${OPENMINDS_ORIGIN}/claim`) input = OPENMINDS_ORIGIN
  if (`https://${page}`.toLowerCase() === `${YT8_ORIGIN}/checkin`) input = YT8_ORIGIN
  return normalizeAndValidateBaseUrl(input)
}

/**
 * 识别 Sub2API 站点。它是自建程序、部署域名任意，
 * 无法像 AnyRouter/AgentRouter 那样按域名判断，只能问一次公开配置接口：
 * 该接口无需鉴权，返回 { code: 0, data: { site_name, turnstile_enabled, ... } }。
 * @returns {Promise<{ok: boolean, siteName?: string, turnstileEnabled?: boolean}>}
 */
export async function probeSub2apiSite(baseUrl) {
  if (isApikeyCasaSite({ baseUrl }) || isNewApiAnyRouterSite({ baseUrl })) return { ok: false }
  try {
    const res = await request(`${baseUrl}/api/v1/settings/public`)
    const data = res.json?.data
    if (res.status !== 200 || res.json?.code !== 0 || !data) return { ok: false }
    // new-api 系没有这个接口路径，能取到这三个字段基本就能确定是 Sub2API
    if (typeof data.registration_enabled !== 'boolean' || !('turnstile_enabled' in data)) {
      return { ok: false }
    }
    return {
      ok: true,
      siteName: data.site_name || '',
      turnstileEnabled: data.turnstile_enabled === true
    }
  } catch {
    return { ok: false }
  }
}

/**
 * session Cookie 能否直接当 new-api 站点使用（如 jianzhile.vip 等
 * 签到接口要求网页会话的魔改站）。能则返回 newapi 会话账号探测结果。
 */
export async function probeSessionAccount(baseUrl, session, siteUserId) {
  if (isNewApiAnyRouterSite({ baseUrl })) return { ok: false, msg: ANYROUTER_AUTH_HINT }
  if (isApikeyCasaSite({ baseUrl })) return { ok: false, msg: APIKEY_CASA_AUTH_HINT }
  const account = { baseUrl, token: session, siteUserId, authMode: 'session' }
  try {
    const info = await newapi.userInfo(account)
    if (info.ok) return { ok: true, type: 'newapi', info }
  } catch {
    // 非 new-api 站点走调用方的后续流程
  }
  return { ok: false }
}

/**
 * 自动探测站点类型（令牌方式添加时用）
 * apikey.casa 用独立 Auth token 验证；其他站点依次尝试 new-api、Veloera。
 * @returns {Promise<{ok: boolean, type?: string, info?: object, msg?: string}>}
 */
export async function probeAccount(baseUrl, token, siteUserId) {
  let host
  try { host = new URL(baseUrl).hostname } catch { host = '' }
  if (isNewApiAnyRouterHost(host)) {
    const info = await anyrouter.userInfo({ baseUrl, token, siteUserId, authMode: 'token' })
    return info.ok ? { ok: true, type: 'anyrouter', info } : { ok: false, msg: info.msg }
  }
  if (isApikeyCasaHost(host)) {
    const info = await apikeycasa.userInfo({ baseUrl, token, siteUserId })
    return info.ok ? { ok: true, type: 'apikeycasa', info } : { ok: false, msg: info.msg }
  }

  // 1) new-api：Bearer 令牌
  try {
    const info = await newapi.userInfo({ baseUrl, token, siteUserId })
    if (info.ok) {
      return { ok: true, type: 'newapi', info }
    }
  } catch (err) {
    return { ok: false, msg: err.message }
  }

  // 2) Veloera：需要站点用户ID
  if (siteUserId) {
    try {
      const info = await veloera.userInfo({ baseUrl, token, siteUserId })
      if (info.ok) {
        return { ok: true, type: 'veloera', info }
      }
    } catch {
      // 网络层失败在上一步已返回，这里静默进入最终失败
    }
  }

  return {
    ok: false,
    msg: siteUserId
      ? '令牌验证失败，请检查地址与令牌是否正确'
      : '令牌验证失败。若为 Veloera 站点，请在指令末尾附加站点用户ID重试'
  }
}
