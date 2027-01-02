import { request } from './common.js'
import { sub2apiLogin } from '../browser.js'
import { persist } from '../store.js'
import { logger } from '../../host/index.js'
import { isOpenMinds, isApifuli, isChatflows, isQingxiang, isYt8, isAjaxws } from '../checkin-policy.js'

/**
 * Sub2API（自研 Go 网关，前端标题 "Sub2API - AI API Gateway"）
 *
 * 与 new-api 系完全不同：接口前缀 /api/v1，响应统一包一层
 * { code: 0, message: "success", data: {...} }，余额字段本身就是美元
 * （balance / free_balance），不存在 new-api 的 quota 换算。
 *
 * 鉴权是 JWT：邮箱密码登录换 access_token（24 小时）+ refresh_token。
 * 签到是否要人机验证由 /checkin/status 决定，因此：
 *   1. 优先用未过期的 access_token 直接调接口；
 *   2. 过期则用 refresh_token 纯 HTTP 续期（不开浏览器）；
 *   3. refresh 也失效时才开浏览器过码重新登录。
 *
 * refresh_token 是一次性的：每次 /auth/refresh 都会轮换，旧值立刻 401，
 * 所以换到新值必须立即写回 account 交由 store 落盘，否则下轮只能重新过码。
 *
 * 签到接口存在两代形态，实测同一套前端代码分别对应：
 *   新版：GET /checkin/status + POST /checkin/attempt + POST /checkin
 *         字段 checked_in / captcha_enabled / captcha_provider / captcha_site_key，
 *         提交要带上 attempt 换来的 attempt_id 与 captcha_token（三步）。
 *   旧版：GET /check-in/status + POST /check-in
 *         字段 checked_in_today / turnstile_required / turnstile_site_key（一步）。
 * 两者路径只差一个连字符，旧代码在新版站点上会拿到 404 并被当成「不支持签到」
 * 而静默跳过，所以这里按 host 探测一次形态再缓存。
 */

const API = '/api/v1'
// access_token 名义有效期 24 小时，留 5 分钟余量避免边界上恰好过期
const EXPIRY_SAFETY_MS = 5 * 60 * 1000

// 探测顺序：新版在前。命中后按 host 缓存，避免每轮签到都白打一次 404
const USER_CHECKIN_SHAPE = {
  name: 'user', kind: 'user', statusPath: '/user/checkin', claimPath: '/user/checkin'
}
// 羊驼中转站：状态和领取分成两个路径，状态字段带连续签到日历。
const YT8_SHAPE = {
  name: 'yt8', kind: 'yt8', statusPath: '/user/checkin/status', claimPath: '/user/checkin'
}
// bytejump：路径与通用 user 版相同，但已签字段和领取奖励字段不同。
const AJAXWS_SHAPE = {
  name: 'ajaxws', kind: 'ajaxws', statusPath: '/user/checkin', claimPath: '/user/checkin'
}
const V1_SHAPE = { name: 'v1', statusPath: '/check-in/status', attemptPath: '', claimPath: '/check-in' }
const CHECKIN_SHAPES = [
  { name: 'v2', statusPath: '/checkin/status', attemptPath: '/checkin/attempt', claimPath: '/checkin' },
  V1_SHAPE,
  // 赞助商签到（tbe）：两段式，begin 拿 token 并声明曝光等待秒数，等满才能 claim。
  // 状态字段与前两代完全不同，单独解析；放最后以免影响老站点的形态探测顺序。
  {
    name: 'tbe',
    kind: 'tbe',
    statusPath: '/tbe-sponsor-checkin/status',
    beginPath: '/tbe-sponsor-checkin/normal/begin',
    attemptPath: '',
    claimPath: '/tbe-sponsor-checkin/normal/claim'
  },
  // 星驰等定制版：同一路径 GET 查状态、POST 领取，不需要签到验证码。
  USER_CHECKIN_SHAPE
]
const CHATFLOWS_SHAPE = {
  name: 'chatflows', kind: 'chatflows', apiPrefix: '/api',
  statusPath: '/checkin/status', claimPath: '/checkin'
}
// OmniAI 的签到是独立日历服务，与主站共用 Bearer，接口不带 /v1。
const OMNIAI_SHAPE = {
  name: 'omniai', kind: 'omniai', apiPrefix: '/api',
  statusPath: '/checkin/status', claimPath: '/checkin'
}
const checkinShapeCache = new Map()

// attempt 相关的失败都由服务端判定上下文（IP、指纹、有效期），重试没有意义，
// 但要能在日志里区分开，否则只会看到一个笼统的「签到失败」。
// 名单取自站点前端的同名集合，另外补上验证码绑定信息不符的几种。
const ATTEMPT_REASONS = new Set([
  'DAILY_CHECKIN_ATTEMPT_REQUIRED',
  'DAILY_CHECKIN_ATTEMPT_INVALID',
  'DAILY_CHECKIN_ATTEMPT_EXPIRED',
  'DAILY_CHECKIN_ATTEMPT_USED',
  'DAILY_CHECKIN_ATTEMPT_IP_MISMATCH',
  'DAILY_CHECKIN_ATTEMPT_CONTEXT_MISMATCH',
  'DAILY_CHECKIN_ATTEMPT_STORE_UNAVAILABLE'
])

// 验证码本身有效，但与 attempt 声明的绑定信息对不上（action / cData / hostname），
// 或同一 token 被重放。这类要单独说明：重试能解决，但得重新取 attempt 再过一次码
const CAPTCHA_BINDING_REASONS = new Set([
  'DAILY_CHECKIN_CAPTCHA_ACTION_MISMATCH',
  'DAILY_CHECKIN_CAPTCHA_CDATA_MISMATCH',
  'DAILY_CHECKIN_CAPTCHA_HOSTNAME_MISMATCH',
  'CAPTCHA_TOKEN_REPLAYED',
  'CAPTCHA_REPLAY_GUARD_UNAVAILABLE'
])

function hostOf(account) {
  try { return new URL(account.baseUrl).hostname } catch { return String(account.baseUrl || '') }
}

function apiUrl(account, path, apiPrefix = API) {
  return `${account.baseUrl}${apiPrefix}${path}`
}

/**
 * 解包 { code, message, data }。code 为 0 才算成功（HTTP 200 也可能是业务失败）
 */
function unwrap(res) {
  const json = res?.json
  if (json && typeof json === 'object' && 'code' in json) {
    const ok = json.code === 0 || json.code === '0'
    return { ok, data: json.data ?? null, msg: json.message || json.msg || '', reason: json.reason || '' }
  }
  return { ok: false, data: null, msg: json?.message || `响应异常 (HTTP ${res?.status})`, reason: '' }
}

function usd(value) {
  const n = Number(value)
  return Number.isFinite(n) ? `$${n.toFixed(2)}` : null
}

/**
 * 余额展示：付费余额为主，免费额度单独标出（两者用途不同，合计会误导）。
 * 免费额度的字段名随接口换代改过：旧版 free_balance，新版 gift_balance。
 * 用 ?? 而不是 ||：旧版余额为 0 时不能被当成缺失而去读另一个字段。
 */
function balanceText(data) {
  const paid = usd(data?.balance)
  const free = usd(data?.free_balance ?? data?.gift_balance)
  if (paid && free) return `${paid} (免费 ${free})`
  return paid || free || '-'
}

function strictEmailSiteName(account) {
  return isAjaxws(account) ? 'bytejump' : isQingxiang(account) ? '轻享AI' : isApifuli(account) ? 'AI福利站' : ''
}

function hasLogin(account) {
  return Boolean(String(account?.loginEmail || '').trim()) && Boolean(String(account?.password || ''))
}

/**
 * 取一个可用 access_token。三级兜底，任何一级成功都会把新凭据写回 account。
 * @param {boolean} forceRenew true 时跳过内存中的 access_token（用于 401 重试）
 * @param {boolean} allowBrowser false 时禁止回退到浏览器登录（列表刷余额等短超时场景用：
 *   开浏览器过码要一两分钟，调用方 10 秒就超时了，任务却还在后台占用全局页面槽位）
 */
async function ensureToken(account, { forceRenew = false, allowBrowser = true } = {}) {
  const notExpired = account.tokenExpiresAt
    ? Number(account.tokenExpiresAt) - EXPIRY_SAFETY_MS > Date.now()
    : false
  if (!forceRenew && account.accessToken && notExpired) {
    return { ok: true, token: account.accessToken }
  }

  // 1) refresh_token 纯 HTTP 续期
  const renewed = await renewByRefreshToken(account)
  if (renewed.ok) return { ok: true, token: renewed.token }
  if (account.authMode === 'refresh' && !hasLogin(account)) return renewed

  // 2) 站点未开启验证码时用邮箱密码直接 HTTP 登录：省去浏览器过码的耗时与
  // 页面槽位占用；allowBrowser=false 的短超时场景同样适用
  if (hasLogin(account) && await captchaDisabled(account)) {
    const direct = await loginByPassword(account)
    if (direct.ok || strictEmailSiteName(account) || isOpenMinds(account)) return direct
  }
  if (strictEmailSiteName(account)) return { ok: false, msg: `无法确认${strictEmailSiteName(account)}登录设置或需要额外验证，请到站点检查后再试` }

  // 3) 浏览器过码重新登录
  if (!allowBrowser) {
    return { ok: false, msg: '凭据已过期，需重新登录（本次查询不启动浏览器，请执行 #中转签到 重新登录）' }
  }
  if (!hasLogin(account)) {
    // 刷新令牌绑定的账号没有密码可用，必须让用户重新取一次
    return {
      ok: false,
      msg: account.authMode === 'refresh'
        ? '刷新令牌已失效，请用「#中转添加刷新令牌 地址」重新绑定'
        : 'Session 已过期且未保存邮箱密码，请重新绑定该站点'
    }
  }
  // 浏览器层的熔断与启动失败是 throw 出来的，这里转成统一的失败返回，
  // 避免异常穿透 adapter.login / getCheckinStatus 等约定返回对象的接口
  let login
  try {
    login = await sub2apiLogin(account)
  } catch (err) {
    return { ok: false, msg: isOpenMinds(account) ? 'OpenMinds 登录需要完成人机验证，请检查站点与插件浏览器环境后重试' : err?.message || String(err) }
  }
  if (isOpenMinds(account)) {
    if (!login.ok) return { ok: false, msg: 'OpenMinds 登录未完成：请确认邮箱密码；若需要人机验证，请启用插件浏览器方案后重试；开启二次验证的账号需到站点处理' }
    const data = login.data
    if (!validOpenMindsTokens(data) || !data.user?.id
      || (account.siteUserId != null && String(account.siteUserId) !== String(data.user.id))) {
      return { ok: false, msg: 'OpenMinds 登录凭据或账号信息无效，请重新绑定' }
    }
  }
  if (!login.ok) return { ok: false, msg: login.msg }
  applyTokens(account, login.data)
  if (login.data.user?.id != null) account.siteUserId = login.data.user.id
  if (login.data.user?.username) account.username = login.data.user.username
  return { ok: true, token: login.data.access_token }
}

/**
 * 用 refresh_token 换一对新凭据（纯 HTTP，不开浏览器）。
 * 站点每次都会轮换 refresh_token 并立刻作废旧值，所以换到就必须写回 account。
 */
const refreshFlights = new WeakMap()
async function renewByRefreshToken(account) {
  if (refreshFlights.has(account)) return await refreshFlights.get(account)
  const flight = refreshOnce(account)
  refreshFlights.set(account, flight)
  try {
    return await flight
  } finally {
    if (refreshFlights.get(account) === flight) refreshFlights.delete(account)
  }
}

async function refreshOnce(account) {
  if (!account.token) return { ok: false, msg: '没有可用的刷新令牌，请重新绑定该站点' }
  let res
  try {
    res = await request(apiUrl(account, '/auth/refresh'), {
      method: 'POST', body: { refresh_token: account.token },
      maxRetry: 0, retryBeforeSend: false, sensitive: true
    })
  } catch {
    // 一次性令牌可能已被服务端消费，不能自动重发，也不能回显包含凭据的异常。
    return { ok: false, msg: '刷新令牌续期未确认，请稍后重试；若已失效，请重新绑定刷新令牌' }
  }
  const { ok, data } = unwrap(res)
  if (res.status >= 200 && res.status < 300 && ok
    && typeof data?.access_token === 'string' && data.access_token.trim()
    && typeof data.refresh_token === 'string' && data.refresh_token.trim()
    && Number.isFinite(Number(data.expires_in)) && Number(data.expires_in) > 0) {
    applyTokens(account, data)
    return { ok: true, token: data.access_token }
  }
  logger.info(`[relay-checkin-plugin] ${account.name} refresh_token 续期失败（HTTP ${res.status}）`)
  return {
    ok: false,
    msg: res.status === 401 || res.status === 403
      ? '刷新令牌已失效，请用「#中转添加刷新令牌 地址」重新绑定'
      : '刷新令牌续期失败，请稍后重试'
  }
}

// 站点公共设置按 host 缓存：验证码开关很少变动，避免每次登录都多一次请求。
// 缓存必须带有效期，且「读到了」和「没读到」要分开记：
// 没读到（站点 5xx、超时、不是 Sub2API 形状）若按永久结论缓存，站点抽一次风就会让
// 该站点在进程存活期内永久退回浏览器过码，只能重启才恢复；所以只给它很短的有效期，
// 既挡住一轮批量签到里的连环重探，又能很快自己好。确定的结论也带有效期，
// 好在站点日后改动验证码开关时自动跟上。
const captchaFlagCache = new Map()
const CAPTCHA_FLAG_TTL_MS = 10 * 60 * 1000
const CAPTCHA_FLAG_MISS_TTL_MS = 60 * 1000

/**
 * 站点是否三种验证码全部关闭。全部关闭时可直接 HTTP 登录，无需浏览器过码。
 * 读取失败按「可能需要验证码」处理，仍走浏览器路径，避免误判导致无法登录。
 */
async function captchaDisabled(account) {
  const host = hostOf(account)
  const cached = captchaFlagCache.get(host)
  if (cached && cached.expiresAt > Date.now()) return cached.disabled
  let disabled = false
  let known = false
  try {
    // 这只是省浏览器的快路径探测，探不到就照旧走浏览器，
    // 不值得吃默认的重试 × 超时把一次登录拖上几十秒
    const res = await request(apiUrl(account, '/settings/public'), { timeoutMs: 5000, maxRetry: 0 })
    const data = res.json?.data
    // 以字段存在为准而非仅看 HTTP 200：非 Sub2API 站点也可能在该路径返回其它内容
    if (res.status === 200 && res.json?.code === 0 && data && 'turnstile_enabled' in data) {
      disabled = data.turnstile_enabled !== true
        && data.aliyun_captcha_enabled !== true
        && data.tencent_captcha_enabled !== true
      known = true
    }
  } catch {
    disabled = false
  }
  captchaFlagCache.set(host, {
    disabled,
    expiresAt: Date.now() + (known ? CAPTCHA_FLAG_TTL_MS : CAPTCHA_FLAG_MISS_TTL_MS)
  })
  return disabled
}

/**
 * 邮箱密码直接 HTTP 登录。仅在 captchaDisabled 为真时调用；
 * 若站点实际需要验证码或启用了两步验证，此处返回业务失败，由调用方回退浏览器路径。
 *
 * 成功响应有两种形状：凭据位于 data 内，或直接位于顶层。两者都需兼容。
 */
async function loginByPassword(account) {
  const strictSite = strictEmailSiteName(account) || (isOpenMinds(account) ? 'OpenMinds' : '')
  const res = await request(apiUrl(account, '/auth/login'), {
    method: 'POST',
    body: { email: String(account.loginEmail || '').trim(), password: String(account.password || '') },
    ...(strictSite
      ? { sensitive: true, maxRetry: 0, retryBeforeSend: false }
      : { retryStatuses: [502, 503, 504, 429], maxRetry: 2, retryDelayMs: 400 })
  })
  const json = res.json || {}
  const failed = typeof json !== 'object' || ('code' in json && json.code !== 0 && json.code !== '0')
  const data = json.data && typeof json.data === 'object' ? json.data : json
  if (strictSite) {
    if (data.requires_2fa || data.temp_token) return { ok: false, msg: `${strictSite}账号需要二次验证，请到站点确认` }
    if (res.status === 429) return { ok: false, msg: `${strictSite}登录过于频繁，请稍后重试` }
    if (account.siteUserId != null && data.user?.id != null && String(account.siteUserId) !== String(data.user.id)) {
      return { ok: false, msg: `${strictSite}登录账号与原绑定不一致，请重新绑定` }
    }
    if (res.status !== 200 || failed
      || typeof data.access_token !== 'string' || !data.access_token.trim()
      || typeof data.refresh_token !== 'string' || !data.refresh_token.trim()
      || !Number.isFinite(Number(data.expires_in)) || !(Number(data.expires_in) > 0)) {
      return { ok: false, msg: `${strictSite}登录失败，请检查邮箱和密码后重试` }
    }
  }
  if (!failed && data?.access_token) {
    applyTokens(account, data)
    if (data.user?.id != null) account.siteUserId = data.user.id
    if (data.user?.username) account.username = data.user.username
    return { ok: true, token: data.access_token }
  }
  const msg = json.message || json.msg || `HTTP ${res.status}`
  logger.info(`[relay-checkin-plugin] ${account.name} HTTP 登录未成功（${msg}）`)
  return { ok: false, msg }
}

/**
 * 写回登录/续期得到的凭据。token 字段存 refresh_token（长期凭据，由 store 落盘），
 * accessToken 与到期时间同样落盘，避免每次重启都白烧一次 refresh。
 *
 * 必须在这里就地落盘，不能只等调用链末尾的 persist()：站点每次 /auth/refresh 都会
 * 轮换 refresh_token 并立刻作废旧值，而 refreshBalances 之类有超时的调用方在超时后
 * 不会等这次续期跑完（那轮 persist 早已结束），新 refresh_token 就只留在内存里，
 * 下一轮必然 401 且不可逆——只能让用户重新绑定。
 */
function applyTokens(account, data) {
  account.accessToken = data.access_token
  if (data.refresh_token) account.token = data.refresh_token
  const expiresIn = Number(data.expires_in)
  account.tokenExpiresAt = Number.isFinite(expiresIn) && expiresIn > 0
    ? Date.now() + expiresIn * 1000
    : null
  // 落盘失败（磁盘满、文件被占用）只记日志：凭据已在内存，不能让本次签到直接失败
  try {
    persist()
  } catch (err) {
    logger.error(`[relay-checkin-plugin] ${account.name} 凭据落盘失败，refresh_token 可能丢失: ${err?.message || err}`)
  }
}

/**
 * 带 access_token 发请求，遇 401/INVALID_TOKEN 自动续期重试一次
 */
async function authed(account, path, { method = 'GET', body = null, allowBrowser = true, apiPrefix = API, retryBeforeSend = true, sensitive = false } = {}) {
  let auth = await ensureToken(account, { allowBrowser })
  if (!auth.ok) return { authFailed: true, msg: auth.msg }

  const send = token => request(apiUrl(account, path, apiPrefix), {
    method,
    headers: { Authorization: `Bearer ${token}` },
    body, retryBeforeSend, sensitive
  })

  let res = await send(auth.token)
  const invalidToken = res.status === 401 ||
    /INVALID_TOKEN|UNAUTHORIZED/i.test(String(res.json?.code || ''))
  if (invalidToken) {
    auth = await ensureToken(account, { forceRenew: true, allowBrowser })
    if (!auth.ok) return { authFailed: true, msg: auth.msg }
    res = await send(auth.token)
  }
  return res
}

const adapter = {
  type: 'sub2api',
  label: 'Sub2API',
  checkinPath: `${API}/check-in`,
  // 奖励额度由站点直接返回美元金额，无需用前后余额差推算
  compareBalance: false,
  reconcileByBalance: false,

  buildHeaders(account) {
    return {
      Authorization: `Bearer ${account.accessToken || ''}`,
      'Content-Type': 'application/json'
    }
  },

  async userInfo(account, { allowBrowser = true } = {}) {
    const res = await authed(account, '/auth/me', { allowBrowser, sensitive: Boolean(strictEmailSiteName(account)) || isOpenMinds(account) })
    if (res.authFailed) return { ok: false, msg: res.msg }
    const { ok, data, msg } = unwrap(res)
    if ((strictEmailSiteName(account) || isOpenMinds(account)) && (res.status !== 200 || !ok || !data?.id
      || (account.siteUserId != null && String(account.siteUserId) !== String(data.id)))) {
      return { ok: false, msg: `未能核实${strictEmailSiteName(account) || 'OpenMinds'}账号信息，请检查绑定后重试` }
    }
    if (!ok || !data) return { ok: false, msg: msg || '获取用户信息失败，请稍后重试' }
    return {
      ok: true,
      username: data.username || data.email || '',
      siteUserId: data.id,
      // 按站点原始单位显示，不进 quotaToUsd；AI福利站页面使用人民币。
      quota: null,
      usedQuota: null,
      balanceText: isApifuli(account) ? (cny(data.balance) ?? '-') : balanceText(data),
      usedText: (isApifuli(account) ? cny(data.total_recharged) : usd(data.total_recharged)) ?? '-'
    }
  },

  async getCheckinStatus(account) {
    if (isOpenMinds(account)) return openMindsStatus(account)
    if (isApifuli(account)) return apifuliStatus(account)
    if (isQingxiang(account)) {
      const res = await authed(account, V1_SHAPE.statusPath, { sensitive: true })
      if (res.authFailed) return { supported: true, ok: false, msg: res.msg }
      const { ok, data } = unwrap(res)
      if (res.status !== 200 || !ok || typeof data?.checked_in_today !== 'boolean' || typeof data.enabled !== 'boolean') {
        return { supported: true, ok: false, msg: '轻享AI 签到状态查询失败，请稍后重试' }
      }
      // 未签时 today_reward 只是预估值。缺少实发金额时仍能判断是否已签。
      const amount = checkinAmount(data.today_reward)
      return {
        supported: true, ok: true, checked: data.checked_in_today, enabled: data.enabled,
        awardText: data.checked_in_today && amount != null ? usd(amount) : null,
        balanceText: balanceText(data), shape: V1_SHAPE
      }
    }
    const host = hostOf(account)
    const cached = checkinShapeCache.get(host)
    const knownShapes = host.toLowerCase().replace(/\.$/, '') === 'xingchiapi.com'
      ? [USER_CHECKIN_SHAPE] : CHECKIN_SHAPES
    const shapes = isAjaxws(account) ? [AJAXWS_SHAPE] : isYt8(account) ? [YT8_SHAPE]
      : host.toLowerCase().replace(/\.$/, '') === 'sub.omniai.cc' ? [OMNIAI_SHAPE]
      : isChatflows(account) ? [CHATFLOWS_SHAPE] : (cached ? [cached] : knownShapes)
    for (let i = 0; i < shapes.length; i++) {
      const shape = shapes[i]
      const isLast = i + 1 >= shapes.length
      let res
      try {
        res = await authed(account, shape.statusPath, { apiPrefix: shape.apiPrefix, sensitive: shape.kind === 'omniai' || shape.kind === 'ajaxws' })
      } catch (err) {
        // 探测阶段的请求异常先让给下一个形态；到最后一个还失败才算真失败
        if (!isLast) continue
        throw err
      }
      if (res.authFailed) return { supported: true, ok: false, msg: res.msg }
      // 只有 404 才算「这个形态不对」，其余状态码都按当前形态解析
      if (res.status === 404 && !isLast) continue
      if (res.status === 404 && shape.kind !== 'ajaxws') return { supported: false }
      const parsedStatus = shape.kind === 'ajaxws' ? parseAjaxwsCheckinStatus(res)
        : shape.kind === 'yt8' ? parseYt8CheckinStatus(res)
        : shape.kind === 'omniai' ? parseOmniaiStatus(res)
        : shape.kind === 'user' ? parseUserCheckinStatus(res)
        : shape.kind === 'chatflows' ? parseChatflowsStatus(res)
        : shape.kind === 'tbe' ? parseTbeStatus(res) : parseCheckinStatus(res)
      if (!cached && (shape.kind !== 'user' || parsedStatus.ok)) {
        checkinShapeCache.set(host, shape)
        logger.info(`[relay-checkin-plugin] ${host} 使用 ${shape.name} 版签到接口（${shape.apiPrefix || API}${shape.statusPath}）`)
      }
      return { ...parsedStatus, shape }
    }
    return { supported: false }
  },

  async checkin(account) {
    const status = await this.getCheckinStatus(account)
    if (status.supported === false) return { ok: false, already: false, msg: '该站点没有签到接口，签不了' }
    if (status.ok && status.enabled === false) {
      return { ok: false, already: false, msg: '站点已关闭签到功能' }
    }
    if (status.ok && status.checked) {
      return {
        ok: true,
        already: true,
        confirmed: true,
        awardText: status.awardText,
        balanceText: status.balanceText
      }
    }
    if (!status.ok) return { ok: false, already: false, msg: status.msg }
    // 站点可以把签到验证换成 cap / hcaptcha / recaptcha，这些插件都还不会过，
    // 明说比让用户等一轮超时更有用。validation 用 'unsupported'：executor 认得出
    // 它不是 turnstile/pow/captcha，于是跳过所有降级尝试并原样保留这句提示
    if (status.unsupportedCaptcha) {
      return {
        ok: false,
        already: false,
        validation: 'unsupported',
        msg: `签到改用 ${status.unsupportedCaptcha} 验证，暂不支持自动通过`
      }
    }

    if (isOpenMinds(account)) return openMindsCheckin(account, status)
    if (isApifuli(account)) return apifuliCheckin(account)
    if (isQingxiang(account)) return qingxiangCheckin(account)
    const shape = status.shape || checkinShapeCache.get(hostOf(account)) || V1_SHAPE
    if (shape.kind === 'ajaxws') return await ajaxwsCheckin(account, shape)
    if (shape.kind === 'yt8') return await yt8Checkin(account, shape, status)
    if (shape.kind === 'omniai') return await omniaiCheckin(account, shape, status)
    if (shape.kind === 'tbe') return await tbeCheckin(account, shape, status)
    if (shape.kind === 'chatflows') return await chatflowsCheckin(account, shape)
    if (shape.kind === 'user') return await userCheckin(account, shape)
    // 新版是三步：attempt 换 attempt_id → 过码 → 带 attempt_id + captcha_token 提交。
    // attempt 自带 expires_at 且服务端会校验 IP/上下文，所以取到就要尽快过码提交。
    let attemptId = ''
    let siteKey = status.siteKey
    let captchaAction = ''
    let captchaCdata = ''
    if (status.captchaRequired && shape.attemptPath) {
      const attempt = await authed(account, shape.attemptPath, { method: 'POST', body: {} })
      if (attempt.authFailed) return { ok: false, already: false, msg: attempt.msg }
      const parsedAttempt = unwrap(attempt)
      if (!parsedAttempt.ok || !parsedAttempt.data?.attempt_id) {
        if (/ALREADY_DONE|already checked in/i.test(`${parsedAttempt.reason} ${parsedAttempt.msg}`)) {
          return { ok: true, already: true, confirmed: true, balanceText: status.balanceText }
        }
        logger.warn(`[relay-checkin-plugin] ${account.name} 创建签到凭证失败`
          + `（HTTP ${attempt.status}${parsedAttempt.reason ? `｜${parsedAttempt.reason}` : ''}）`
          + `${parsedAttempt.msg ? `：${parsedAttempt.msg}` : ''}`)
        return { ok: false, already: false, msg: parsedAttempt.msg || '创建签到凭证失败，请稍后重试' }
      }
      attemptId = parsedAttempt.data.attempt_id
      // attempt 会带自己的 site key 与挑战绑定信息，全部以 attempt 为准：
      // action / cData 对不上时后端回 DAILY_CHECKIN_CAPTCHA_ACTION_MISMATCH
      siteKey = parsedAttempt.data.captcha_site_key || siteKey
      captchaAction = parsedAttempt.data.captcha_action || ''
      captchaCdata = parsedAttempt.data.captcha_cdata || ''
      const provider = String(parsedAttempt.data.captcha_provider || '').toLowerCase()
      if (provider && provider !== 'none' && provider !== 'turnstile') {
        return {
          ok: false,
          already: false,
          validation: 'unsupported',
          msg: `签到改用 ${provider} 验证，暂不支持自动通过`
        }
      }
    }

    // 签到开了 Turnstile 时先在浏览器里取 token（登录本身也可能顺带完成）
    let turnstileToken = ''
    if (status.captchaRequired) {
      const solved = await sub2apiLogin(account, {
        siteKey,
        tokenOnly: true,
        action: captchaAction,
        cdata: captchaCdata
      })
      if (!solved.ok) {
        // 已经开过浏览器了，别让执行器再降级去试 new-api 风格的过码：
        // 那条路在这类站点上必然拿不到 site key，只会用兜底文案盖掉这里的真实原因
        return { ok: false, already: false, validation: 'turnstile', browserTried: true, msg: solved.msg }
      }
      turnstileToken = solved.turnstileToken || ''
    }

    // 两代形态的字段名不同：新版认 captcha_token + attempt_id，旧版认 turnstile_token
    const body = shape.attemptPath
      ? { attempt_id: attemptId || undefined, captcha_token: turnstileToken || undefined }
      : { turnstile_token: turnstileToken }
    const res = await authed(account, shape.claimPath, { method: 'POST', body })
    if (res.authFailed) return { ok: false, already: false, msg: res.msg }
    const parsed = parseSub2apiCheckin(res)
    // 这一轮已经用浏览器过过码了，提交仍失败时同样不该再降级。
    // 字段名跟着接口换代改成了 captchaRequired，别再写 turnstileRequired（恒 undefined）
    if (status.ok && status.captchaRequired) parsed.browserTried = true
    return parsed
  },

  async login(account) {
    const auth = await ensureToken(account, { forceRenew: true })
    if (!auth.ok) return { ok: false, msg: auth.msg }
    return { ok: true }
  },

  /**
   * 只用刷新令牌换凭据，绝不回退到浏览器登录。
   * 供「#中转添加刷新令牌」校验：那类站点本来就过不了码，
   * 回退只会白等两分钟再报一个无关的过码失败。
   */
  async renew(account) {
    return await renewByRefreshToken(account)
  }
}

/** AI福利站：独立的兑换签到接口，金额单位与网页一致为人民币。 */
const APIFULI_CHECKIN_PATH = '/redeem/checkin'
function cny(value) {
  if (typeof value !== 'number' && (typeof value !== 'string' || !value.trim())) return null
  const amount = Number(value)
  return Number.isFinite(amount)
    ? new Intl.NumberFormat('zh-CN', { style: 'currency', currency: 'CNY', minimumFractionDigits: 2, maximumFractionDigits: 8 }).format(amount)
    : null
}

async function apifuliStatus(account) {
  const res = await authed(account, APIFULI_CHECKIN_PATH, { sensitive: true })
  if (res.authFailed) return { supported: true, ok: false, msg: res.msg }
  const { ok, data } = unwrap(res)
  if (res.status !== 200 || !ok || typeof data?.enabled !== 'boolean' || typeof data.checked_in !== 'boolean') {
    return { supported: true, ok: false, msg: 'AI福利站签到状态查询失败，请稍后重试' }
  }
  // reward 在未签时是预计奖励；只从当日历史记录取已到账奖励，不能误报下一档奖励。
  const today = typeof data.date === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(data.date) ? data.date : null
  const record = today && Array.isArray(data.history?.items) ? data.history.items.find(item => item?.date === today) : null
  const amount = record ? checkinAmount(record.reward) : null
  return {
    supported: true, ok: true, enabled: data.enabled, checked: data.checked_in,
    awardText: data.checked_in && amount != null ? cny(amount) : null
  }
}

async function apifuliCheckin(account) {
  const uncertain = { ok: true, already: false, confirmed: false, uncertain: true, msg: 'AI福利站签到未确认，请稍后查看站点状态' }
  let res
  try {
    // 空请求体与网页一致。非幂等领取只发一次，断线后交执行器只读复核。
    res = await request(apiUrl(account, APIFULI_CHECKIN_PATH), {
      method: 'POST', headers: { Authorization: `Bearer ${account.accessToken}` },
      maxRetry: 0, retryBeforeSend: false, sensitive: true
    })
  } catch { return uncertain }
  if (res.status === 429) return { ok: false, already: false, msg: 'AI福利站签到过于频繁，请稍后重试' }
  if (res.status === 401 || res.status === 403) return { ok: false, already: false, msg: 'AI福利站登录失效或无权签到，请到站点确认' }
  const { ok, data } = unwrap(res)
  const amount = checkinAmount(data?.reward)
  if (res.status !== 200 || !ok || amount == null || (data.checked_in != null && data.checked_in !== true)) return uncertain
  return { ok: true, already: false, confirmed: true, awardText: cny(amount) }
}

/** 轻享AI 签到页直接提交空请求，沿用刚查状态的登录凭据，结果不明仅由执行器读状态复核。 */
async function qingxiangCheckin(account) {
  const uncertain = { ok: true, already: false, confirmed: false, uncertain: true, msg: '轻享AI 签到未确认，请稍后查看站点状态' }
  let res
  try {
    res = await request(apiUrl(account, V1_SHAPE.claimPath), {
      method: 'POST', headers: { Authorization: `Bearer ${account.accessToken}` },
      retryBeforeSend: false, sensitive: true
    })
  } catch { return uncertain }
  const { ok, data } = unwrap(res)
  if (res.status === 429) return { ok: false, already: false, msg: '轻享AI 签到过于频繁，请稍后重试' }
  if (res.status === 401 || res.status === 403) return { ok: false, already: false, msg: '轻享AI 登录失效或无权签到，请到站点确认' }
  if (res.status !== 200 || !ok) return uncertain
  if (data?.already_checked_in === true) return { ok: true, already: true, confirmed: true }
  const amount = checkinAmount(data?.reward_amount)
  if (amount == null || (data.already_checked_in != null && data.already_checked_in !== false)) return uncertain
  const bonus = data.koi_win?.won === true ? checkinAmount(data.koi_win.amount) : null
  return {
    ok: true, already: false, confirmed: true, awardText: usd(amount),
    msg: bonus > 0 ? `锦鲤奖励 ${usd(bonus)}` : ''
  }
}

/** 星驰等定制版：amount 是配置奖励；只有领取响应的 amount 能作为本次所得。 */
function checkinAmount(value) {
  if (typeof value !== 'number' && (typeof value !== 'string' || !value.trim())) return null
  const n = Number(value)
  return Number.isFinite(n) && n >= 0 ? n : null
}

/** bytejump 个人页：reward 是配置额度，不能把状态查询当作本次到账。 */
export function parseAjaxwsCheckinStatus(res) {
  const { ok, data } = unwrap(res)
  if (res.status !== 200 || !ok || typeof data?.enabled !== 'boolean'
    || typeof data.checked_in_today !== 'boolean'
    || (data.enabled && checkinAmount(data.reward) == null)) {
    return { supported: true, ok: false, msg: 'bytejump 签到状态查询失败，请稍后重试' }
  }
  return {
    supported: true, ok: true, enabled: data.enabled, checked: data.checked_in_today,
    captchaRequired: false, awardText: null, balanceText: null
  }
}

async function ajaxwsCheckin(account, shape) {
  const uncertain = () => ({
    ok: true, already: false, confirmed: false, uncertain: true,
    msg: 'bytejump 签到结果未确认，请稍后查询站点状态'
  })
  let res
  try {
    // 与网页一致：无请求体。发送后断线不重发，由执行器只读复核。
    res = await authed(account, shape.claimPath, {
      method: 'POST', retryBeforeSend: false, sensitive: true
    })
  } catch { return uncertain() }
  if (res.authFailed) return { ok: false, already: false, msg: res.msg }
  const { ok, data, reason } = unwrap(res)
  if (res.status === 409 || /ALREADY|CHECKIN_ALREADY/i.test(String(reason))) {
    try {
      const state = await authed(account, shape.statusPath, { sensitive: true })
      const checked = state.authFailed ? null : parseAjaxwsCheckinStatus(state)
      if (checked?.ok && checked.checked) return { ok: true, already: true, confirmed: true }
    } catch { return uncertain() }
    return { ok: false, already: false, msg: 'bytejump 未确认今日签到，请稍后查询' }
  }
  const reward = checkinAmount(data?.reward)
  if (res.status >= 200 && res.status < 300 && ok && reward != null) {
    return { ok: true, already: false, confirmed: true, awardText: usd(reward), balanceText: null }
  }
  if (res.status === 429) return { ok: false, already: false, msg: 'bytejump 签到过于频繁，请稍后重试' }
  if (res.status === 401 || res.status === 403) return { ok: false, already: false, msg: 'bytejump 登录失效或无权签到，请到站点确认' }
  if (res.status >= 400 && res.status < 500) return { ok: false, already: false, msg: 'bytejump 未完成签到，请稍后重试' }
  return uncertain()
}

export function parseUserCheckinStatus(res) {
  const { ok, data } = unwrap(res)
  const amount = checkinAmount(data?.amount)
  if (res.status < 200 || res.status >= 300 || !ok
    || typeof data?.enabled !== 'boolean' || typeof data.claimed_today !== 'boolean'
    || (data.enabled && (amount == null || (!data.claimed_today && amount <= 0)))) {
    return { supported: true, ok: false, msg: '站点签到状态返回异常，请稍后重试' }
  }
  return {
    supported: true, ok: true, enabled: data.enabled, checked: data.claimed_today,
    captchaRequired: false, awardText: null, balanceText: null
  }
}

/**
 * 羊驼中转站签到状态。字段与普通 user/checkin 不同：
 * checked_in_today 表示今日已签，today_reward 是今日奖励，balance 是网页余额。
 * 未签时 today_reward 只是可领金额，不能当作已到账奖励展示。
 */
export function parseYt8CheckinStatus(res) {
  const { ok, data } = unwrap(res)
  if (res.status !== 200 || !ok || !data || typeof data !== 'object'
    || typeof data.checked_in_today !== 'boolean') {
    return { supported: true, ok: false, msg: '羊驼中转站签到状态返回异常，请稍后重试' }
  }
  const reward = checkinAmount(data.today_reward)
  return {
    supported: true, ok: true,
    enabled: data.enabled !== false,
    checked: data.checked_in_today,
    captchaRequired: false,
    awardText: data.checked_in_today && reward != null ? usd(reward) : null,
    balanceText: usd(data.balance)
  }
}

async function yt8Checkin(account, shape, status) {
  const uncertain = () => ({
    ok: true, already: false, confirmed: false, uncertain: true,
    msg: '羊驼中转站签到未确认，请稍后查询站点状态'
  })
  let res
  try {
    // 与网页一致：空请求体，单次提交；断线或 5xx 交给执行器只读复核。
    res = await authed(account, shape.claimPath, {
      method: 'POST', retryBeforeSend: false, sensitive: true
    })
  } catch { return uncertain() }
  if (res.authFailed) return { ok: false, already: false, msg: res.msg }
  const { ok, data, reason } = unwrap(res)
  if (res.status === 409 || /ALREADY|CHECKIN_ALREADY/i.test(String(reason))) {
    try {
      const state = await authed(account, shape.statusPath, { sensitive: true })
      const checked = state.authFailed ? null : parseYt8CheckinStatus(state)
      if (checked?.ok && checked.checked) {
        return {
          ok: true, already: true, confirmed: true,
          awardText: checked.awardText, balanceText: checked.balanceText
        }
      }
    } catch { return uncertain() }
    return { ok: false, already: false, msg: '站点未确认今日签到，请稍后查询' }
  }
  const reward = checkinAmount(data?.reward)
  if (res.status === 429) return { ok: false, already: false, msg: '羊驼中转站签到过于频繁，请稍后重试' }
  if (res.status === 401 || res.status === 403) return { ok: false, already: false, msg: '羊驼中转站登录失效或无权签到，请到站点确认' }
  if (res.status >= 200 && res.status < 300 && ok && reward != null) {
    return {
      ok: true, already: false, confirmed: true,
      awardText: usd(reward), balanceText: usd(data?.balance)
    }
  }
  // 不转发站点任意 message，避免把内部字段或敏感内容带到结果图和日志。
  if (res.status >= 400 && res.status < 500) return { ok: false, already: false, msg: '站点未完成签到，请稍后重试' }
  return uncertain()
}

async function userCheckin(account, shape) {
  let res
  try {
    // 与公开前端一致：不带 body。一次领取不自动重发，响应不明交给执行器只读复核。
    res = await authed(account, shape.claimPath, {
      method: 'POST', retryBeforeSend: false, sensitive: true
    })
  } catch {
    return { ok: true, already: false, confirmed: false, uncertain: true, msg: '签到未确认，请稍后查询站点状态' }
  }
  if (res.authFailed) return { ok: false, already: false, msg: res.msg }
  const { ok, data, reason } = unwrap(res)
  if (reason === 'CHECKIN_ALREADY_CLAIMED' || res.status === 409) {
    const state = await authed(account, shape.statusPath)
    const status = state.authFailed ? null : parseUserCheckinStatus(state)
    if (status?.ok && status.checked) return { ok: true, already: true, confirmed: true }
    return { ok: false, already: false, msg: '站点未确认今日签到，请稍后查询' }
  }
  const status = parseUserCheckinStatus({ status: res.status, json: { code: ok ? 0 : -1, data: data?.status } })
  const amount = checkinAmount(data?.amount)
  if (status.ok && status.checked && amount != null) {
    return { ok: true, already: false, confirmed: true, awardText: usd(amount), balanceText: null }
  }
  if (res.status === 401 || res.status === 403) return { ok: false, already: false, msg: '凭据无效，请重新绑定该站点' }
  // 不转发任意站点 message，避免凭据或排障字段出现在结果图与日志中。
  if (res.status >= 400 && res.status < 500) return { ok: false, already: false, msg: '站点未完成签到，请稍后重试' }
  return { ok: true, already: false, confirmed: false, uncertain: true, msg: '签到未确认，请稍后查询站点状态' }
}

/** OmniAI：amount 未签时是预计奖励，已签时才是当日实际领取金额。 */
export function parseOmniaiStatus(res) {
  const { ok, data } = unwrap(res)
  const amount = checkinAmount(data?.amount)
  if (res.status !== 200 || !ok || typeof data?.enabled !== 'boolean'
    || typeof data.checked_in !== 'boolean' || typeof data.can_checkin !== 'boolean'
    || (data.can_checkin && (!data.enabled || data.checked_in))
    || ((data.can_checkin || data.checked_in) && amount == null)) {
    return { supported: true, ok: false, msg: '站点签到状态返回异常，请稍后重试' }
  }
  return {
    supported: true, ok: true, enabled: data.enabled, checked: data.checked_in,
    canCheckin: data.can_checkin, captchaRequired: false,
    awardText: data.checked_in ? usd(amount) : null, balanceText: null
  }
}

async function omniaiCheckin(account, shape, status) {
  if (!status.canCheckin) return { ok: false, already: false, msg: '站点当前不可签到，请稍后重试' }
  const uncertain = () => ({
    ok: true, already: false, confirmed: false, uncertain: true,
    msg: '签到未确认，请稍后查询站点状态'
  })
  let res
  try {
    // 按公开日历页面发送：Bearer、无请求体。结果不明时只读复核，不能自动重领。
    res = await authed(account, shape.claimPath, {
      method: 'POST', apiPrefix: shape.apiPrefix, retryBeforeSend: false, sensitive: true
    })
  } catch { return uncertain() }
  if (res.authFailed) return { ok: false, already: false, msg: res.msg }
  if (res.status === 409) {
    try {
      const state = await authed(account, shape.statusPath, { apiPrefix: shape.apiPrefix, sensitive: true })
      const checked = state.authFailed ? null : parseOmniaiStatus(state)
      if (checked?.ok && checked.checked) {
        return { ok: true, already: true, confirmed: true, awardText: checked.awardText, balanceText: null }
      }
    } catch { return uncertain() }
    return { ok: false, already: false, msg: '站点未确认今日签到，请稍后查询' }
  }
  const { ok, data } = unwrap(res)
  const amount = checkinAmount(data?.amount)
  if (res.status >= 200 && res.status < 300 && ok && amount != null) {
    return { ok: true, already: false, confirmed: true, awardText: usd(amount), balanceText: null }
  }
  if (res.status === 401) return { ok: false, already: false, msg: '登录已失效，请重新绑定该站点' }
  if (res.status === 403) return { ok: false, already: false, msg: '签到已暂停或账号无权签到，请到站点查看' }
  if (res.status === 429) return { ok: false, already: false, msg: '签到过于频繁，请稍后重试' }
  // 不回显站点任意 message；5xx 或畸形响应不能断言未领取，由执行器复核。
  if (res.status >= 400 && res.status < 500) return { ok: false, already: false, msg: '站点未完成签到，请稍后重试' }
  return uncertain()
}

/** 自定义签到页 /checkin/：与主站共用 Bearer，接口不带 /v1。真机仅在 Linux/JiuLi 验证。 */
export function parseChatflowsStatus(res) {
  const { ok, data } = unwrap(res)
  if (res.status !== 200 || !ok || typeof data?.can_checkin !== 'boolean'
    || typeof data?.checked_in !== 'boolean' || data.can_checkin === data.checked_in) {
    logger.warn(`[relay-checkin-plugin] ChatflowsAI 状态异常（HTTP ${res.status}｜${res.json?.code}）：${res.json?.message || '响应字段异常'}`)
    return { supported: true, ok: false, msg: '签到状态查询失败，请稍后重试' }
  }
  return {
    supported: true, ok: true, enabled: true, checked: data.checked_in,
    captchaRequired: false,
    awardText: data.checked_in && data.amount != null ? usd(data.amount) : null,
    balanceText: data.balance != null ? usd(data.balance) : null
  }
}

async function chatflowsCheckin(account, shape) {
  const res = await authed(account, shape.claimPath, { method: 'POST', apiPrefix: shape.apiPrefix })
  if (res.authFailed) return { ok: false, already: false, msg: res.msg }
  const { ok, data } = unwrap(res)
  if (res.status === 409 || String(res.json?.code) === '409') {
    // 领取与状态查询可能有并发，409 后复核本轮状态，不凭错误码宣称已领取。
    const statusRes = await authed(account, shape.statusPath, { apiPrefix: shape.apiPrefix })
    const status = statusRes.authFailed ? null : parseChatflowsStatus(statusRes)
    if (status?.ok && status.checked) {
      return { ok: true, already: true, confirmed: true, awardText: status.awardText, balanceText: status.balanceText }
    }
  } else if (res.status >= 200 && res.status < 300 && ok
    && data?.amount != null && Number.isFinite(Number(data.amount))) {
    return {
      ok: true, already: false, confirmed: true, awardText: usd(data.amount),
      balanceText: data.balance != null ? usd(data.balance) : null
    }
  }
  logger.warn(`[relay-checkin-plugin] ChatflowsAI 领取失败（HTTP ${res.status}｜${res.json?.code}）：${res.json?.message || '响应字段异常'}`)
  return { ok: false, already: false, msg: '签到未完成，请稍后重试' }
}

/**
 * 解析签到响应。成功时 data 与 /check-in/status 同构，
 * already_checked_in 为真代表本次是重复签到。
 */
export function parseSub2apiCheckin(res) {
  const { ok, data, msg, reason } = unwrap(res)
  if (CAPTCHA_BINDING_REASONS.has(String(reason))) {
    // token 有效但绑定信息不符：下一轮会重新取 attempt 并按它声明的 action/cData 过码
    return { ok: false, already: false, msg: '验证凭据与站点声明的绑定信息不符，下轮会重新取凭证' }
  }
  if (ATTEMPT_REASONS.has(String(reason))) {
    // attempt 类失败是服务端对 IP / 指纹 / 有效期的判定，重试同一份凭证没用
    return { ok: false, already: false, msg: '签到凭证未被站点接受，请稍后重试' }
  }
  if (/RATE_LIMITED/i.test(reason)) {
    return { ok: false, already: false, msg: '签到过于频繁，已被站点限流，请稍后重试' }
  }
  if (/ALREADY_DONE/i.test(reason)) {
    return { ok: true, already: true, confirmed: true, msg: '今日已签到' }
  }
  if (/CAPTCHA|TURNSTILE/i.test(reason) || /turnstile|captcha/i.test(msg)) {
    return { ok: false, already: false, validation: 'turnstile', msg: msg || '签到要求人机验证' }
  }
  if (res.status === 401 || res.status === 403) {
    return { ok: false, already: false, msg: '凭据无效，请重新绑定' }
  }
  if (!ok) {
    if (/already|已签/i.test(msg)) return { ok: true, already: true, confirmed: true, msg: '今日已签到' }
    return { ok: false, already: false, msg: msg || '签到失败' }
  }
  const already = data?.already_checked_in === true
  return {
    ok: true,
    already,
    confirmed: true,
    awardText: usd(data?.reward_amount)
      ?? usd(data?.today_reward)
      // 赞助商签到把发放金额放在 amount
      ?? usd(data?.amount)
      ?? usd(data?.reward_template?.value)
      ?? null,
    balanceText: balanceText(data),
    msg: ''
  }
}

/**
 * 解析赞助商签到（tbe）状态。与前两代没有共用字段：
 * 是否已签看 normal_done，功能开关在 config.normal_checkin_enabled，
 * 今日奖励只能从 recent_records 里按日期取，接口本身不返回余额。
 */
export function parseTbeStatus(res) {
  const { ok, data, msg } = unwrap(res)
  const checked = data?.normal_done
  if (!ok || typeof checked !== 'boolean') {
    return { supported: true, ok: false, msg: msg || `签到状态查询失败 (HTTP ${res.status})` }
  }
  const cfg = data.config || {}
  const today = String(data.today || '').slice(0, 10)
  const todayRecord = (Array.isArray(data.recent_records) ? data.recent_records : []).find(
    record => record?.checkin_type === 'normal' && String(record?.checkin_date || '').slice(0, 10) === today
  )
  return {
    supported: true,
    ok: true,
    checked,
    enabled: cfg.normal_checkin_enabled !== false,
    // 普通签到不过码；看广告那一路才要，插件不做
    captchaRequired: false,
    unsupportedCaptcha: '',
    siteKey: '',
    awardText: checked ? (usd(todayRecord?.amount) ?? null) : null,
    // 该接口不返回余额，留空让执行器去 userInfo 取，避免显示成 '-'
    balanceText: null,
    waitSeconds: Number(cfg.sponsor_popup_seconds) || 0
  }
}

/**
 * 赞助商签到：begin 取一次性 token，按站点声明的曝光时长等待后再 claim。
 * 等待是硬要求（前端同样是倒计时到 0 才放开领取按钮），提前提交会被判无效。
 */
async function tbeCheckin(account, shape, status) {
  let timezone = 'Asia/Shanghai'
  try {
    timezone = Intl.DateTimeFormat().resolvedOptions().timeZone || timezone
  } catch {
    // 取不到系统时区就用默认值，站点只用它判断"今天"
  }
  const begin = await authed(account, shape.beginPath, { method: 'POST', body: { timezone } })
  if (begin.authFailed) return { ok: false, already: false, msg: begin.msg }
  const parsedBegin = unwrap(begin)
  if (!parsedBegin.ok) {
    if (/ALREADY_DONE|already completed|already checked in/i.test(`${parsedBegin.reason} ${parsedBegin.msg}`)) {
      return {
        ok: true,
        already: true,
        confirmed: true,
        awardText: status.awardText,
        balanceText: status.balanceText
      }
    }
    logger.warn(`[relay-checkin-plugin] ${account.name} 赞助签到开场失败`
      + `（HTTP ${begin.status}${parsedBegin.reason ? `｜${parsedBegin.reason}` : ''}）`
      + `${parsedBegin.msg ? `：${parsedBegin.msg}` : ''}`)
    return { ok: false, already: false, msg: parsedBegin.msg || '签到没准备好呀，晚点再试试~' }
  }
  const token = parsedBegin.data?.token
  if (!token) {
    // 这一步的真实响应结构没有公开文档，缺字段时把原样内容记下来便于定位
    logger.warn(`[relay-checkin-plugin] ${account.name} 赞助签到未返回凭证：`
      + `${JSON.stringify(parsedBegin.data ?? null).slice(0, 200)}`)
    return { ok: false, already: false, msg: '站点没给签到凭证呀，晚点再试试~' }
  }
  const declared = Number(parsedBegin.data.wait_seconds)
  const waitSec = Number.isFinite(declared) && declared > 0 ? declared : Number(status.waitSeconds) || 0
  // 上限兜底：站点若声明一个离谱的时长，不能让签到任务一直挂着
  const waitMs = Math.min(30, Math.max(0, Math.ceil(waitSec))) * 1000
  if (waitMs > 0) await new Promise(resolve => setTimeout(resolve, waitMs))
  const res = await authed(account, shape.claimPath, { method: 'POST', body: { token, timezone } })
  if (res.authFailed) return { ok: false, already: false, msg: res.msg }
  return parseSub2apiCheckin(res)
}

/**
 * 解析两代形态的签到状态。字段名整代变过，用 ?? 而不是 || ：
 * checked_in 为 false 时不能被当成缺失而回落到另一个字段。
 */
export function parseCheckinStatus(res) {
  const { ok, data, msg } = unwrap(res)
  const checked = data?.checked_in ?? data?.checked_in_today
  if (!ok || typeof checked !== 'boolean') {
    return { supported: true, ok: false, msg: msg || `签到状态查询失败 (HTTP ${res.status})` }
  }
  const captchaOn = (data.captcha_enabled ?? data.turnstile_required) === true
  const provider = String(data.captcha_provider || (captchaOn ? 'turnstile' : '')).toLowerCase()
  const knownProvider = !provider || provider === 'none' || provider === 'turnstile'
  return {
    supported: true,
    ok: true,
    checked,
    // 站点可以整体关掉签到功能，这时 enabled 为 false 但接口仍在
    enabled: data.enabled !== false,
    captchaRequired: captchaOn && knownProvider,
    unsupportedCaptcha: captchaOn && !knownProvider ? provider : '',
    siteKey: data.captcha_site_key || data.turnstile_site_key || '',
    awardText: checked
      ? (usd(data.today_reward) ?? usd(data.reward_template?.value) ?? null)
      : null,
    balanceText: balanceText(data)
  }
}

export { balanceText as sub2apiBalanceText, unwrap as unwrapSub2api, hasLogin as hasSub2apiLogin }
export default adapter

/** OpenMinds 的 /claim/api 是独立裸 JSON 服务；每日补满，不领取邀请奖励。 */
function validOpenMindsTokens(data) {
  return data && typeof data.access_token === 'string' && data.access_token.trim()
    && typeof data.refresh_token === 'string' && data.refresh_token.trim()
    && Number.isFinite(Number(data.expires_in)) && Number(data.expires_in) > 0
}

async function openMindsStatus(account) {
  let res
  try {
    res = await authed(account, '/status', { apiPrefix: '/claim/api', sensitive: true })
  } catch { return { supported: true, ok: false, msg: 'OpenMinds 每日额度查询失败，请稍后重试' } }
  if (res.authFailed) return { supported: true, ok: false, msg: res.msg }
  const data = res.json
  if (res.status !== 200 || !data || data.error || typeof data.enabled !== 'boolean'
    || typeof data.claimed_today !== 'boolean'
    || checkinAmount(data.available) == null || checkinAmount(data.balance) == null
    || (data.claimed_today && checkinAmount(data.claimed_amount) == null)) {
    return { supported: true, ok: false, msg: 'OpenMinds 每日额度状态无效或登录失效，请到站点检查' }
  }
  return {
    supported: true, ok: true, enabled: data.enabled, checked: data.claimed_today,
    available: Number(data.available), captchaRequired: false,
    // target_usd 是补满目标，available 是预计可领；只有 claimed_amount 才是今日实际到账。
    awardText: data.claimed_today ? usd(data.claimed_amount) : null,
    balanceText: usd(data.balance)
  }
}

async function openMindsCheckin(account, status) {
  if (status.available < 0.01) return {
    ok: true, already: true, confirmed: true, statusTextOverride: '余额已满',
    msg: '当前余额已满，无需领取；每日额度不累积', balanceText: status.balanceText
  }
  const uncertain = { ok: true, already: false, confirmed: false, uncertain: true,
    msg: 'OpenMinds 领取未确认，请稍后查看站点状态' }
  let res
  try {
    // 领取 POST 不续期重发、不重试；执行器只读复核，避免重复领取。
    res = await request(`${account.baseUrl}/claim/api/daily`, {
      method: 'POST', headers: { Authorization: `Bearer ${account.accessToken}` },
      maxRetry: 0, retryBeforeSend: false, sensitive: true
    })
  } catch { return uncertain }
  if (res.status === 429) return { ok: false, already: false, msg: 'OpenMinds 领取过于频繁，请稍后重试' }
  if (res.status === 401 || res.status === 403) return { ok: false, already: false, msg: 'OpenMinds 登录失效或无权领取，请到站点确认' }
  const amount = checkinAmount(res.json?.amount)
  if (res.status !== 200 || amount == null || res.json?.error) return uncertain
  return { ok: true, already: false, confirmed: true, awardText: usd(amount) }
}
