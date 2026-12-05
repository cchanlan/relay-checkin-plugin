import { promisify } from 'node:util'
import { gunzip, inflate, brotliDecompress } from 'node:zlib'
import { getConfig } from '../config.js'
import { assertSafeRequestUrl } from '../url-security.js'
import { logger } from '../../host/index.js'

/**
 * 按代理配置判断某 host 是否走代理，返回代理地址或 null（纯函数便于测试）
 * hosts 为域名关键字（包含匹配）；空数组 = 配置了代理后全部走代理
 */
export function matchProxy(host, proxyCfg) {
  if (!proxyCfg?.url) return null
  const hosts = (Array.isArray(proxyCfg.hosts) ? proxyCfg.hosts : []).filter(Boolean)
  if (!hosts.length) return proxyCfg.url
  return hosts.some(h => String(host).includes(String(h))) ? proxyCfg.url : null
}

/**
 * 当前配置下某 host 应使用的代理地址（无需代理返回 null）
 * @param {boolean} forBrowser 无头浏览器用：proxy.useForBrowser=false 时返回 null
 *   （Clash 等开启 TUN/系统代理时，Chrome 显式走 --proxy-server 可能形成环路，
 *   此时应让浏览器直连、由系统层透明代理转发）
 */
export function proxyForHost(host, forBrowser = false) {
  const cfg = getConfig().proxy
  if (forBrowser && cfg?.useForBrowser === false) return null
  return matchProxy(host, cfg)
}

/**
 * 账号 baseUrl 的域名，取不到时原样返回（提示里点名站点用）
 */
export function hostOf(account) {
  try { return new URL(account?.baseUrl).hostname } catch { return String(account?.baseUrl || '') }
}

/**
 * 识别 AgentRouter 官方域名与国内备用域名，统一给出直连建议。
 */
function normalizedProxyHost(value = '') {
  let host = String(value || '').trim().toLowerCase()
  try {
    if (host.includes('://')) host = new URL(host).hostname.toLowerCase()
    else if (host.includes('/')) host = new URL(`https://${host}`).hostname.toLowerCase()
  } catch {}
  return host.replace(/\.$/, '')
}

function isHostOrSubdomain(host, domain) {
  return host === domain || host.endsWith(`.${domain}`)
}

/**
 * 出口被站点判高风险时，按当前配置给出可执行的处理建议。
 * AgentRouter 的 air-outer.com 备用域名用于国内直连，不要引导用户给它加代理。
 * @param {string} host 站点域名或 URL
 */
export function proxySetupHint(host = '') {
  const cfg = getConfig().proxy || {}
  const hosts = (Array.isArray(cfg.hosts) ? cfg.hosts : []).filter(Boolean)
  const named = String(host || '').trim()
  const hostname = normalizedProxyHost(named)
  const officialAgentRouter = isHostOrSubdomain(hostname, 'agentrouter.org')
  const domesticAgentRouter = isHostOrSubdomain(hostname, 'air-outer.com')

  if (officialAgentRouter) {
    return 'AgentRouter 遇到代理或滑动验证问题时，可改用国内备用域名 https://ps.air-outer.com 重新绑定并直连；'
      + '不要将 air-outer.com 加入 proxy.hosts。若其他站点仍需代理，proxy.hosts 不要留空（空列表代表全站代理）。'
  }
  if (domesticAgentRouter) {
    if (cfg.url && !hosts.length) {
      return 'AgentRouter 国内备用域名应直连；当前 proxy.hosts 为空会让所有站点走代理，请改为只列出需要代理的域名，且不要加入 air-outer.com。'
    }
    const matched = hosts.filter(h => hostname.includes(String(h).toLowerCase()))
    if (matched.length) {
      return `AgentRouter 国内备用域名应直连；请从 proxy.hosts 移除匹配关键字：${matched.join('、')}。`
    }
    return 'AgentRouter 国内备用域名应直连，无需为该站设置代理；若仍失败，请稍后重试或联系站点。'
  }

  const target = named ? `${named} ` : '该站 '
  const panel = '（锅巴面板：中转站签到 → 代理设置）'
  if (!cfg.url) {
    const extra = hosts.length ? `，并把 ${target}加进 proxy.hosts` : ''
    return `请主人在 proxy.url 填一个非机房的 http 代理${extra}后重试${panel}`
  }
  // 代理配了，但这个站没进白名单 —— 它压根没走代理，换代理不解决问题
  if (hosts.length && !hosts.some(h => named && named.includes(String(h)))) {
    return `请主人把 ${target}加进 proxy.hosts 后重试${panel}`
  }
  return `请主人把 proxy.url 换成另一个非机房的代理后重试${panel}`
}

const responseDecoders = {
  gzip: promisify(gunzip),
  'x-gzip': promisify(gunzip),
  deflate: promisify(inflate),
  br: promisify(brotliDecompress)
}

/** node:https does not transparently decode compressed responses like fetch does. */
export async function decodeProxyResponse(buffer, contentEncoding = '') {
  const encodings = String(contentEncoding).toLowerCase().split(',').map(s => s.trim()).filter(s => s && s !== 'identity')
  let decoded = buffer
  for (const encoding of encodings.reverse()) {
    const decode = responseDecoders[encoding]
    if (!decode) throw new Error('代理响应使用了不支持的压缩格式')
    try {
      decoded = await decode(decoded, { maxOutputLength: 8 * 1024 * 1024 })
    } catch {
      throw new Error('代理响应解压失败，请稍后重试')
    }
  }
  return decoded.toString('utf8')
}

let proxyAgentCache = null

/**
 * 复用 Yunzai 根目录自带的 https-proxy-agent 构建代理 Agent（按代理地址缓存）
 * 兼容 v7（具名导出 HttpsProxyAgent）与 v5（默认导出）
 */
async function getProxyAgent(proxyUrl) {
  if (proxyAgentCache?.url === proxyUrl) return proxyAgentCache.agent
  let mod
  try {
    mod = await import('https-proxy-agent')
  } catch {
    throw new Error('代理不可用，请主人检查配置里的 proxy.url')
  }
  const HttpsProxyAgent = mod.HttpsProxyAgent ?? mod.default
  if (typeof HttpsProxyAgent !== 'function') {
    throw new Error('代理不可用，请主人检查配置里的 proxy.url')
  }
  proxyAgentCache = { url: proxyUrl, agent: new HttpsProxyAgent(proxyUrl) }
  return proxyAgentCache.agent
}

/**
 * 经 http 代理请求 https 站点（node:https + proxy agent；不跟随重定向，与 fetch 路径语义一致）
 * 用独立定时器兜底超时：options.timeout 依赖 socket 分配，代理 CONNECT 阶段挂起时不会触发
 */
async function proxiedRequest(url, { method, headers, body, timeoutMs, proxyUrl }) {
  const agent = await getProxyAgent(proxyUrl)
  const { request: httpsRequest } = await import('node:https')
  return await new Promise((resolve, reject) => {
    // 握手完成才算「请求可能已经发出」：TLS 握手（含代理 CONNECT）阶段失败时目标站点
    // 一个字节都没收到，连非幂等的签到 POST 也能安全重发。
    let secureConnected = false
    // 超时必须是「一定能结束」的兜底：代理 CONNECT 阶段挂起时 req.destroy() 不保证触发
    // 'error'，只靠事件驱动会把请求一直挂着。
    let settled = false
    const finish = (fn, value) => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      fn(value)
    }
    const req = httpsRequest(url, { method, headers, agent }, res => {
      const chunks = []
      res.on('data', c => chunks.push(c))
      res.on('error', err => finish(reject, err))
      res.on('end', async () => {
        let text
        try {
          text = await decodeProxyResponse(Buffer.concat(chunks), res.headers['content-encoding'])
        } catch (err) {
          finish(reject, err)
          return
        }
        let json = null
        try {
          json = JSON.parse(text)
        } catch {
          // 非 JSON 响应
        }
        finish(resolve, {
          status: res.statusCode,
          json,
          contentType: String(res.headers['content-type'] || ''),
          textSnippet: json ? '' : text.slice(0, 512),
          bodyLength: text.length,
          setCookies: Array.isArray(res.headers['set-cookie'])
            ? res.headers['set-cookie']
            : (res.headers['set-cookie'] ? [String(res.headers['set-cookie'])] : [])
        })
      })
    })
    req.on('socket', socket => {
      if (!socket?.encrypted) return
      // 顺序很关键：socket 交给请求时 _secureEstablished 仍是 false，握手完成才置 true。
      // 复用连接池里已握手的 socket 不会再触发 secureConnect，两个判据都要看。
      // （getProtocol() 在握手前就会返回版本号，不能拿来判断。）
      if (socket._secureEstablished === true) {
        secureConnected = true
        return
      }
      socket.once('secureConnect', () => { secureConnected = true })
    })
    const timer = setTimeout(() => {
      finish(reject, new Error('代理请求超时，请稍后重试'))
      req.destroy()
    }, timeoutMs)
    req.on('error', err => {
      // 握手没完成就被对端拒掉（典型：边缘节点偶发回 SSL alert 40 handshake failure）：
      // 请求一个字节都没发出去，可以安全重发。自己发起的超时不算（可能已经送达）。
      if (!secureConnected) err.preRequestFailure = true
      finish(reject, err)
    })
    if (body != null) req.write(body)
    req.end()
  })
}

/**
 * 非 JSON 响应只记录形状，不记录正文：HTML 里可能回显用户信息，接口 URL 也可能带
 * 一次性令牌。有限标记足够区分 Cloudflare 页面、登录页和普通空响应。
 */
function requestPathname(targetUrl) {
  try { return new URL(targetUrl).pathname || '/' } catch { return '[invalid-url]' }
}

function logNonJsonResponse(method, targetUrl, response) {
  if (response?.json != null) return
  const snippet = String(response?.textSnippet || '')
  const markers = [
    /<!doctype\s+html|<html[\s>]/i.test(snippet) ? 'html' : '',
    /cloudflare|turnstile|challenge-platform/i.test(snippet) ? 'cloudflare' : '',
    /登录|login|sign[ -]?in/i.test(snippet) ? 'login' : ''
  ].filter(Boolean)
  logger.warn(`[relay-checkin-plugin] ${method} ${requestPathname(targetUrl)} 返回非 JSON：`
    + `HTTP ${response?.status ?? '?'}｜Content-Type=${response?.contentType || '未知'}`
    + `｜长度=${Number.isFinite(response?.bodyLength) ? response.bodyLength : '未知'}`
    + `｜类型=${markers.join(',') || '未知'}`)
}

/**
 * 发起 JSON 请求（带超时与重试；命中代理配置的 https 站点走代理）
 * sensitive=true 时隐藏传输异常原文，避免认证请求的异常回显凭据。
 * @param {object} opts { method, headers, body: JSON 对象或字符串,
 *                        timeoutMs: 覆盖配置超时, maxRetry: 覆盖配置重试次数,
 *                        retryStatuses: 命中这些状态码时重试（明确否定才重发）,
 *                        retryDelayMs: 重试前等待毫秒数,
 *                        retryBeforeSend: false 禁止非幂等请求的握手阶段重试 }
 * @returns {Promise<{status: number, json: object|null, setCookies: string[]}>}
 */
export async function request(url, { method = 'GET', headers = {}, body = null, timeoutMs = null, maxRetry = null, retryStatuses = null, retryDelayMs = 0, retryBeforeSend = true, sensitive = false } = {}) {
  const cfg = getConfig()
  const tMs = timeoutMs ?? (cfg.request.timeout || 15) * 1000
  const normalizedMethod = String(method || 'GET').toUpperCase()
  const idempotent = ['GET', 'HEAD', 'OPTIONS'].includes(normalizedMethod)
  // 签到 POST 不能自动重试：第一次可能已在服务端成功，只是响应在途中丢失。
  const retries = idempotent ? (maxRetry ?? (cfg.request.retry ?? 2)) : 0
  // 例外：连接在「请求发出前」就失败（TLS 握手被拒、代理都连不上）时服务端必然没收到，
  // 即便非幂等也能安全重发。边缘节点偶发的 SSL alert 40 就属于这一类。
  const preRequestRetries = idempotent || retryBeforeSend === false ? 0 : 2
  // 收到「明确否定」的状态码（网关 502/503/504 等）时可以重试：此时服务端一定没有
  // 成功，重发不存在「可能已生效」的风险。只有调用方显式传 retryStatuses 才启用，
  // 重试次数取显式 maxRetry（非幂等请求不会因此被默认重发）。
  const retryableStatuses = Array.isArray(retryStatuses)
    ? retryStatuses.map(Number).filter(Number.isFinite)
    : []
  const statusRetries = retryableStatuses.length
    ? Math.max(0, Number(maxRetry ?? (cfg.request.retry ?? 2)) || 0)
    : 0
  let requestBody = body
  const fullHeaders = {
    'User-Agent': cfg.request.userAgent,
    Accept: 'application/json',
    ...headers
  }
  if (body != null && typeof body !== 'string' && !Buffer.isBuffer(body)) {
    requestBody = JSON.stringify(body)
    if (!Object.keys(fullHeaders).some(key => key.toLowerCase() === 'content-type')) {
      fullHeaders['Content-Type'] = 'application/json'
    }
  }
  const safeUrl = await assertSafeRequestUrl(url)
  const targetUrl = safeUrl.href
  const proxyUrl = safeUrl.protocol === 'https:' ? proxyForHost(safeUrl.hostname) : null

  let lastErr = null

  // 两类重试各自计数：传输层错误只对幂等请求重试（「不知道成没成」不重发），
  // 状态码重试只认明确否定的应答（服务端一定没成功，重发安全）。
  let transportRetriesUsed = 0
  let statusRetriesUsed = 0
  let preRequestRetriesUsed = 0
  const shouldRetryStatus = response => {
    if (!statusRetries || statusRetriesUsed >= statusRetries) return false
    if (!retryableStatuses.includes(Number(response?.status))) return false
    statusRetriesUsed++
    lastErr = new Error(`HTTP ${response.status}`)
    logger.info(`[relay-checkin-plugin] ${normalizedMethod} ${requestPathname(targetUrl)} 返回 HTTP ${response.status}`
      + `，重试 ${statusRetriesUsed}/${statusRetries}`)
    return true
  }
  const sleepBeforeRetry = () => (retryDelayMs > 0
    ? new Promise(resolve => setTimeout(resolve, retryDelayMs))
    : null)
  // 三类重试共用这个循环：传输层（仅幂等）、状态码（显式 opt-in）、请求未发出（含非幂等）。
  // 三类预算各自计数、互不挤占，所以上界必须是总和：取较大值会让先耗尽的那类提前结束
  // 循环，别的类没花完的预算被白白丢掉。
  const maxAttempts = retries + statusRetries + preRequestRetries
  for (let attempt = 0; attempt <= maxAttempts; attempt++) {
    if (proxyUrl) {
      try {
        const response = await proxiedRequest(targetUrl, {
          method: normalizedMethod,
          headers: fullHeaders,
          body: requestBody,
          timeoutMs: tMs,
          proxyUrl
        })
        response.host = safeUrl.hostname
        if (shouldRetryStatus(response)) {
          const wait = sleepBeforeRetry()
          if (wait) await wait
          continue
        }
        logNonJsonResponse(normalizedMethod, targetUrl, response)
        return response
      } catch (err) {
        lastErr = err
        // 握手阶段失败 = 请求一个字节都没发出去：先用这块预算，不够再走幂等预算
        if (err?.preRequestFailure && preRequestRetriesUsed < preRequestRetries) {
          preRequestRetriesUsed++
          logger.info(`[relay-checkin-plugin] ${normalizedMethod} ${requestPathname(targetUrl)} 在请求发出前失败`
            + `（${sensitive ? '网络连接失败' : (err?.message || err)}），重试 ${preRequestRetriesUsed}/${preRequestRetries}`)
          continue
        }
        if (transportRetriesUsed >= retries) break
        transportRetriesUsed++
        continue
      }
    }
    const controller = new AbortController()
    let timedOut = false
    const timer = setTimeout(() => {
      timedOut = true
      controller.abort()
    }, tMs)
    try {
      const res = await fetch(targetUrl, {
        method: normalizedMethod,
        headers: fullHeaders,
        body: requestBody,
        redirect: 'manual',
        signal: controller.signal
      })
      let json = null
      let text = ''
      if (typeof res.text === 'function') {
        text = await res.text()
        try { json = JSON.parse(text) } catch { /* 非 JSON 响应 */ }
      } else {
        try { json = await res.json() } catch { /* 测试桩或非 JSON 响应 */ }
      }
      const response = {
        status: res.status,
        json,
        // 域名要跟着响应走：parseCheckinResult 只拿到 (status, json, meta)，
        // 而「出口被封」这类结论必须点名域名才能把 proxy.hosts 那一步说清楚
        host: safeUrl.hostname,
        contentType: String(res.headers?.get?.('content-type') || ''),
        textSnippet: json ? '' : text.slice(0, 512),
        bodyLength: text.length,
        setCookies: responseSetCookies(res.headers)
      }
      if (shouldRetryStatus(response)) {
        const wait = sleepBeforeRetry()
        if (wait) await wait
        continue
      }
      logNonJsonResponse(normalizedMethod, targetUrl, response)
      return response
    } catch (err) {
      lastErr = timedOut
        ? new Error(`请求超时，请稍后重试`)
        : err
      if (transportRetriesUsed >= retries) break
      transportRetriesUsed++
    } finally {
      clearTimeout(timer)
    }
  }
  // 用户只会看到「连不上」这类人话，真实原因（超时/DNS/证书）只有这里留得住。
  // 只记 pathname：查询串里可能带一次性令牌。
  const detail = sensitive ? '网络连接失败，请稍后重试' : (lastErr?.message || String(lastErr))
  logger.warn(`[relay-checkin-plugin] ${normalizedMethod} ${requestPathname(targetUrl)} 请求失败: ${detail}`)
  throw new Error(`${normalizedMethod} 请求失败: ${sensitive ? detail : (friendlyTransportError(lastErr) || detail)}`)
}

/**
 * 传输层错误翻成人话：OpenSSL 的 alert 编号（如 alert 40 = handshake failure）对用户没有
 * 意义，但「站点在握手阶段拒绝」这层含义必须说清，否则会被误读成 Cookie / 密码错误。
 */
function friendlyTransportError(err) {
  const text = String(err?.message || '')
  if (/alert number 40|handshake failure/i.test(text)) {
    return '站点在 TLS 握手阶段拒绝了连接（边缘节点偶发），重试后仍未成功'
  }
  if (/ECONNREFUSED|EHOSTUNREACH|ENETUNREACH/i.test(text)) {
    return '连不上站点（网络或代理不通），重试后仍未成功'
  }
  return ''
}

function responseSetCookies(headers) {
  if (!headers) return []
  if (typeof headers.getSetCookie === 'function') {
    const values = headers.getSetCookie()
    if (Array.isArray(values)) return values.map(String)
  }
  const combined = headers.get?.('set-cookie')
  return combined ? [String(combined)] : []
}

/**
 * 阿里云 WAF 的拦截页：HTTP 仍是 200、Content-Type 是 text/html，
 * 正文带 aliyun_waf_* 埋点或滑块验证组件。只看 status 会误判成「站点响应异常」，
 * 因此单独识别，让上层能给出「站点挂了 WAF」而不是含糊的 HTTP 提示。
 * @param {{json?: object|null, textSnippet?: string}} response request() 的返回值
 */
export function isAliyunWafPage(response) {
  if (response?.json != null) return false
  const snippet = String(response?.textSnippet || '')
  if (!snippet) return false
  return /aliyun_waf_(?:aa|bb)|aliyunCaptcha|acw_sc__v2|Access Verification/i.test(snippet)
}

/**
 * Cloudflare 防火墙的整站拦截页（Error 1020 一类）：HTTP 403 + text/html，
 * 标题是「Attention Required! | Cloudflare」、正文写「Sorry, you have been blocked」。
 *
 * 必须与 5 秒盾/Turnstile 挑战页分开：挑战页真实浏览器能过，这种按出口 IP、ASN 或地区
 * 下的封禁页真实浏览器也过不去（实测同一台机器直连 403、换代理出口后首页与 /api/* 全部 200），
 * 所以不能拉起浏览器白等一轮，只能提示换出口。
 * 注意这种页面里同样带 challenge-platform 脚本，不能凭它判成「可过码」。
 * @param {{json?: object|null, textSnippet?: string, status?: number}} response request() 的返回值
 */
export function isCloudflareBlockPage(response) {
  if (response?.json != null) return false
  const snippet = String(response?.textSnippet || '')
  if (!snippet) return false
  return /Attention Required!?\s*\|\s*Cloudflare|you have been blocked|cf-error-details|Error\s*10(?:0[0-9]|1[0-9]|2[0-9])\b/i.test(snippet)
}

/**
 * new-api 系 quota 换算美元（500000 quota = $1），兼容字符串数字；
 * 缺失值（null/undefined/空串）返回 null 而非 $0.00
 */
export function quotaToUsd(quota) {
  if (quota === null || quota === undefined || quota === '') return null
  const n = Number(quota)
  if (!Number.isFinite(n)) return null
  return '$' + (n / 500000).toFixed(2)
}

/**
 * 解析 /api/user/self 响应为统一结构
 */
export function parseUserInfo(json) {
  if (!json?.success || !json?.data) {
    return { ok: false, msg: json?.message || '获取用户信息失败，请稍后重试' }
  }
  const d = json.data
  return {
    ok: true,
    username: d.display_name || d.username || '',
    siteUserId: d.id,
    quota: d.quota,
    usedQuota: d.used_quota,
    checkedIn: typeof d.checked_in === 'boolean' ? d.checked_in : null,
    balanceText: quotaToUsd(d.quota) ?? '-',
    usedText: quotaToUsd(d.used_quota) ?? '-'
  }
}

/**
 * 识别签到接口要求的校验类型。
 * NewAPI 及其魔改站的校验提示既可能放在 message，也可能放在 code/error_code，
 * 因此先统一分类，再由执行器选择 Turnstile、POW 或普通 WAF 处理。
 */
export function classifyValidation(json, meta = {}) {
  const msg = json?.message || json?.msg || json?.error?.message || ''
  const code = json?.code || json?.error_code || json?.error?.code || ''
  const text = `${code} ${msg} ${meta.textSnippet || ''}`
  // 出口被 Cloudflare 封禁的拦截页正文里同时带 cloudflare / challenge-platform 字样，
  // 会被下面的 waf、turnstile 两档吃掉，所以先按页面结构判掉。
  if (isCloudflareBlockPage({ json, textSnippet: meta.textSnippet })) return 'cfBlock'
  if (/pow[_ -]?shield|pow[_ -]?(?:captcha|token)|verification_required|verification_expired|verification_invalid|需要完成安全验证|安全验证|security verification|proof.?of.?work/i.test(text)) {
    return 'pow'
  }
  if (/turnstile/i.test(text)) return 'turnstile'
  // new-api 把签到所需的人机验证凭据统称「人机验证 token」，它要的是 Turnstile/hCaptcha
  // 这类浏览器过码，而不是魔改站的图形验证码接口（/api/user/checkin/captcha）。
  // 含糊的「人机验证」维持原分类，避免误伤使用图形验证码的站点。
  if (/人机验证\s*token|human verification token/i.test(text)) return 'turnstile'
  if (/captcha|验证码|人机|请打开网站|请从网站页面发起签到/i.test(text)) return 'captcha'
  if (/访问验证|checking your browser|aliyun_waf|acw_sc|cloudflare|waf/i.test(text)) return 'waf'
  return null
}

/**
 * 解析签到响应为统一结构
 */
export function parseCheckinResult(status, json, meta = {}) {
  if ([520, 521, 522, 523, 524, 525, 526].includes(Number(status))) {
    return { ok: false, already: false, msg: `站点源服务器无响应 (HTTP ${status})` }
  }
  if (status === 404) {
    return { ok: false, already: false, msg: '站点无此签到接口（可能未启用签到功能）' }
  }
  if (status === 301 || status === 302) {
    return { ok: false, already: false, msg: '被重定向到登录页，凭据可能已失效' }
  }
  const msg = json?.message || json?.msg || json?.error?.message || ''
  const validation = classifyValidation(json, meta)
  if (validation) {
    const validationMessage = {
      turnstile: '站点开启了 Turnstile 人机验证，无法直接签到',
      pow: '站点要求完成安全验证（POW），无法直接签到',
      captcha: '站点要求完成验证码/人机验证，无法直接签到',
      waf: '请求被站点 WAF/人机验证拦截',
      // meta 就是 request() 的响应对象，host 由它带下来（走代理和直连两条路都有）
      cfBlock: `站点拦下了机器人所在的网络出口，${proxySetupHint(meta?.host || '')}`
    }[validation]
    return { ok: false, already: false, validation, msg: validationMessage }
  }
  if (status === 401 || status === 403) {
    return { ok: false, already: false, msg: `凭据无效或已过期 (HTTP ${status})` }
  }
  if (Number(status) === 0 && meta?.error) {
    return { ok: false, already: false, msg: `请求失败：${String(meta.error)}` }
  }
  if (!json) {
    return { ok: false, already: false, msg: `响应异常 (HTTP ${status})` }
  }
  const success = json.success === true ||
    (json.success == null && (json.ret === 1 || json.code === 0 || json.code === '0'))
  if (success) {
    // new-api 为 quota_awarded；Veloera 为 quota（均为本次奖励额度）
    const award = json.data?.quota_awarded ?? json.data?.quota ?? json.quota_awarded ?? json.quota ?? null
    return { ok: true, already: false, msg: msg || '签到成功', awardQuota: award }
  }
  // 站点整体没开签到：不是执行失败，也没有可签的东西（签到功能未启用/已关闭/搬到别处）。
  // 记成成功态并覆盖状态文案，避免每轮都在报表里占一条异常；原始原因仅记录日志，展示使用统一批注。
  if (/签到功能未启用|签到未启用|签到功能已关闭|签到已关闭|未开启签到|签到功能未开启|check-?in (?:is )?(?:not enabled|disabled)/i.test(msg)) {
    logger.info(`[relay-checkin-plugin] 站点签到功能未开启（${msg}），标记为跳过签到`)
    return { ok: true, already: false, statusTextOverride: '跳过签到', msg: '不支持该站点' }
  }
  if (/已签|签过|重复签|already/i.test(msg)) {
    return { ok: true, already: true, msg: '今日已签到' }
  }
  return { ok: false, already: false, msg: msg || '签到失败' }
}

/**
 * 用签到前后的「余额 + 累计消耗」推导新增额度，避免把同时发生的消费算成负奖励。
 */
export function deriveAwardQuota(before, after) {
  const values = [before?.quota, before?.usedQuota, after?.quota, after?.usedQuota].map(Number)
  if (values.some(value => !Number.isFinite(value))) return null
  const delta = (values[2] + values[3]) - (values[0] + values[1])
  return delta > 0 ? delta : null
}
