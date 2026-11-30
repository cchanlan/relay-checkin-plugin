/** Only the migrated official host uses New API; legacy mirrors keep their session flow. */
export function isNewApiAnyRouterHost(host) {
  return String(host || '').trim().toLowerCase().replace(/\.$/, '') === 'anyrouter.top'
}

export function isNewApiAnyRouterSite(site) {
  if (site?.baseUrl) {
    try { return isNewApiAnyRouterHost(new URL(site.baseUrl).hostname) } catch { return false }
  }
  return isNewApiAnyRouterHost(site?.host)
}

export const ANYROUTER_AUTH_HINT = 'AnyRouter 已升级 New API，旧 session 已不可用。请在站点“安全与访问 → 访问令牌”创建含 profile:read、wallet:read、wallet:write 权限的令牌，再私聊发送：#中转添加 https://anyrouter.top 访问令牌'

export const ANYROUTER_TOKEN_HINT = 'AnyRouter 访问令牌无效、过期或缺少权限。请在“安全与访问 → 访问令牌”检查 profile:read、wallet:read、wallet:write 权限，重新生成后私聊发送：#中转添加 https://anyrouter.top 访问令牌'

export function anyRouterBindingRestriction(site, kind) {
  return isNewApiAnyRouterSite(site) && kind !== 'token' ? ANYROUTER_AUTH_HINT : null
}
