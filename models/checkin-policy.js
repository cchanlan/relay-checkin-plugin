/**
 * 检查账号名是否命中跳过清单（纯函数便于测试）
 * accountName 通常为站点 host；skipHosts 按包含匹配，规则与 proxy.hosts 相同
 */
export function matchSkipHost(accountName, skipHosts) {
  if (!Array.isArray(skipHosts) || !skipHosts.length) return false
  return skipHosts.some(h => h && String(accountName).includes(String(h)))
}

/** ChatflowsAI 的签到页独立于 Sub2API 标准接口，按真实域名匹配。 */
export function isChatflows(account) {
  try { return new URL(account.baseUrl).hostname === 'ai.chatflowsai.com' } catch { return false }
}

export const QINGXIANG_ORIGIN = 'https://gogo.aiqingxiang.xyz'
export const OPENASTRA_ORIGIN = 'https://www.openastra.cloud'
export const OPENMINDS_ORIGIN = 'https://openminds.one'

export const AJAXWS_ORIGIN = 'https://ai.ajaxws.xyz'

/** bytejump 的邮箱登录与个人页签到仅匹配指定站点。 */
export function isAjaxws(site) {
  try {
    return new URL(site?.baseUrl || `https://${site?.host}`).hostname.toLowerCase().replace(/\.$/, '') === 'ai.ajaxws.xyz'
  } catch { return false }
}

export const YT8_ORIGIN = 'https://a.yt8.top'

/** 羊驼中转站使用 Sub2API 的邮箱密码登录与独立日历签到，仅匹配指定域名。 */
export function isYt8(site) {
  try {
    return new URL(site?.baseUrl || `https://${site?.host}`).hostname.toLowerCase().replace(/\.$/, '') === 'a.yt8.top'
  } catch { return false }
}

/** OpenMinds 每日补额仅匹配官网。 */
export function isOpenMinds(site) {
  try {
    return new URL(site?.baseUrl || `https://${site?.host}`).hostname.toLowerCase().replace(/\.$/, '') === 'openminds.one'
  } catch { return false }
}

export const APIFULI_ORIGIN = 'https://apifuli.com'

/** AI福利站只匹配官网，不匹配相似域名或任意子域名。 */
export function isApifuli(site) {
  try {
    return new URL(site?.baseUrl || `https://${site?.host}`).hostname.toLowerCase().replace(/\.$/, '') === 'apifuli.com'
  } catch { return false }
}

export function isQingxiang(site) {
  return site?.baseUrl === QINGXIANG_ORIGIN
}

/** OpenAstra 使用 New API 的登录与签到接口，仅匹配指定官网域名。 */
export function isOpenAstraSite(site) {
  let host = String(site?.host || '').trim().toLowerCase().replace(/\.$/, '')
  if (!host && site?.baseUrl) {
    try { host = new URL(site.baseUrl).hostname.toLowerCase().replace(/\.$/, '') } catch {}
  }
  return host === 'www.openastra.cloud'
}

// 宿主 cron 只负责唤醒，日期与时刻统一按北京时间计算，不依赖系统时区。
export const SITE_CHECKIN_CRON = '0 * * * * *'
export const SITE_CHECKIN_TASK_NAME = '中转站午后签到'

export function beijingClock(now = Date.now()) {
  const date = new Date(Number(now) + 8 * 60 * 60 * 1000)
  return { day: date.toISOString().slice(0, 10), minutes: date.getUTCHours() * 60 + date.getUTCMinutes() }
}

export function shouldScheduleAccount(account, { siteOnly = false, now = Date.now() } = {}) {
  if (account.auto === false) return false
  if (!siteOnly) return !isChatflows(account)
  if (!isChatflows(account)) return false
  const { day, minutes } = beijingClock(now)
  if (minutes < 12 * 60 + 10 || account.lastSiteAutoDay === day) return false
  const signedAt = Date.parse(account.lastCheckinAt)
  if (account.lastCheckinConfirmed === true && Number.isFinite(signedAt) && signedAt <= Number(now)) {
    const signed = beijingClock(signedAt)
    if (signed.day === day && signed.minutes >= 12 * 60) return false
  }
  return true
}
