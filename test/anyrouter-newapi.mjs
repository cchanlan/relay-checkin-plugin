/** AnyRouter New API 回归：仅假令牌、mock HTTP；请在无 data/ 的隔离副本运行。 */
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { gzipSync, deflateSync, brotliCompressSync } from 'node:zlib'
const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const DATA = path.join(ROOT, 'data')
if (fs.existsSync(DATA)) throw new Error('请在不含 data/ 的独立插件副本运行，不能使用在线插件目录')
const { installHost } = await import('../host/index.js')
const { withDefaults } = await import('../models/config.js')
const logs = []
const cfg = withDefaults({ browser: { enable: false }, proxy: { url: '' }, request: { retry: 0 }, security: { allowedPrivateHosts: ['anyrouter.top', 'legacy.anyrouter.example'] } })
installHost({ kind: 'ng', dataDir: DATA, defaultSelfId: () => '10000', logger: Object.fromEntries(['info','warn','error','mark'].map(k => [k,(...args) => logs.push(args.join(' '))])), getConfig: () => cfg })
const adapter = (await import('../models/adapters/anyrouter.js')).default
const { getAccountAdapter, probeAccount, probeSessionAccount, preferredBindingForHost, bindingRestrictionForSite, probeSub2apiSite } = await import('../models/adapters/index.js')
const { isNewApiAnyRouterHost } = await import('../models/anyrouter-policy.js')
const { decodeProxyResponse } = await import('../models/adapters/common.js')
const { checkinAccount } = await import('../models/executor.js')
const { RelayCheckinCore, disposeBinds } = await import('../apps/checkin.js')
const { upsertAccount, getEntry } = await import('../models/store.js')
const ACCOUNT = { name: 'anyrouter.top', baseUrl: 'https://anyrouter.top', type: 'anyrouter', authMode: 'token', token: 'FAKE_ANYROUTER_ACCESS_TOKEN', siteUserId: '8' }
const now = new Date()
const month = `${now.getFullYear()}-${String(now.getMonth()+1).padStart(2,'0')}`
const today = `${month}-${String(now.getDate()).padStart(2,'0')}`
const SELF = 'GET https://anyrouter.top/api/user/self'
const STATUS = `GET https://anyrouter.top/api/user/checkin?month=${month}`
const POST = 'POST https://anyrouter.top/api/user/checkin'
const user = (quota = 2500000) => ({ success: true, data: { id: 8, username: 'fake-user', quota, used_quota: 0 } })
const state = (checked, award = 500000) => ({ success: true, data: { stats: { checked_in_today: checked, records: checked ? [{ checkin_date: today, quota_awarded: award }] : [] } } })
let routes = {}
let calls = []
const realFetch = global.fetch
const postCalls = () => calls.filter(c => c.key.startsWith('POST '))
function reset(status = state(false), post = { success: true, data: { quota_awarded: 500000 } }) {
 calls = []
 routes = { [SELF]: { body: user() }, [STATUS]: { body: status }, [POST]: { body: post } }
}
global.fetch = async (url, opts = {}) => {
 const key = `${opts.method || 'GET'} ${url}`
 calls.push({ key, headers: opts.headers, body: opts.body })
 const route = routes[key]
 assert.ok(route, `未定义 mock 路由: ${key}`)
 const res = typeof route === 'function' ? await route(opts) : route
 return { status: res.status ?? 200, headers: { get: () => res.html ? 'text/html' : 'application/json', getSetCookie: () => [] }, text: async () => res.html ?? JSON.stringify(res.body ?? null) }
}
let passed = 0
async function test(name, fn) { await fn(); passed++; console.log(`OK ${name}`) }
try {
 await test('只匹配迁移后的官方域名，支持大小写与 FQDN，保留镜像协议', async () => {
  for (const h of ['anyrouter.top','ANYROUTER.TOP','anyrouter.top.']) assert.equal(isNewApiAnyRouterHost(h), true)
  for (const h of ['',null,'anyrouter.top.evil.test','evil-anyrouter.top','legacy.anyrouter.example','sub.anyrouter.top']) assert.equal(isNewApiAnyRouterHost(h), false)
  assert.equal(preferredBindingForHost('anyrouter.top'), 'token')
  assert.equal(preferredBindingForHost('legacy.anyrouter.example'), 'cookie')
 })
 await test('Cookie、邮箱、刷新令牌绑定均明确提示新鉴权，不误用通用探测', async () => {
  for(const kind of ['cookie','email','refresh']) assert.match(bindingRestrictionForSite({baseUrl:ACCOUNT.baseUrl}, kind), /访问令牌/)
  assert.equal(bindingRestrictionForSite({baseUrl:ACCOUNT.baseUrl}, 'token'), null)
  calls = []
  assert.equal((await probeSessionAccount(ACCOUNT.baseUrl,'FAKE_SESSION',8)).ok,false)
  assert.equal(calls.length,0)
 })
 await test('旧 type=newapi 记录也路由至站点适配器，不影响其他站点', async () => {
  assert.equal(getAccountAdapter({...ACCOUNT,type:'newapi'}),adapter)
  assert.equal(getAccountAdapter({...ACCOUNT,baseUrl:'https://other.example',type:'newapi'}).type,'newapi')
 })
 await test('Bearer 头与 WAF 头隔离，令牌不会变成 session Cookie', async () => {
  const h=adapter.buildHeaders(ACCOUNT,'session=OTHER_USER; acw_sc__v2=FAKE_WAF')
  assert.equal(h.Authorization,`Bearer ${ACCOUNT.token}`)
  assert.equal(h.Cookie,'acw_sc__v2=FAKE_WAF')
  assert.equal(adapter.buildHeaders(ACCOUNT).Cookie,undefined)
 })
 await test('新令牌绑定只读验证，自动读取站点用户 ID', async () => {
  reset()
  const p = await probeAccount(ACCOUNT.baseUrl,ACCOUNT.token)
  assert.equal(p.ok,true); assert.equal(p.type,'anyrouter'); assert.equal(p.info.siteUserId,8)
  assert.deepEqual(calls.map(c=>c.key),[SELF]); assert.equal(postCalls().length,0)
 })
 await test('官方站跳过 Sub2API 探测，不触发无关 WAF 请求', async () => {
  reset(); assert.equal((await probeSub2apiSite(ACCOUNT.baseUrl)).ok,false); assert.equal(calls.length,0)
 })
 await test('完整添加入口：两种前缀、群私聊都能验证新令牌并读取 ID', async () => {
  for(const prefix of ['#中转','#中转站']) for(const isGroup of [false,true]) {
   reset(); let saved; const replies=[]; const recalls=[]
   const e={user_id:20001,self_id:10000,isGroup,group_id:isGroup?900:null,message_id:'fake-msg',sender:{nickname:'fake'},msg:`${prefix}添加 ${ACCOUNT.baseUrl} ${ACCOUNT.token}`}
   e.group={recallMsg:async id=>recalls.push(id)}
   const core=new RelayCheckinCore({e,reply:async text=>replies.push(String(text))})
   core.saveAccount=async (account,info)=>{saved={account,info}}
   await core.add()
   assert.equal(saved.account.type,'anyrouter'); assert.equal(saved.account.authMode,'token'); assert.equal(saved.account.siteUserId,8)
   assert.equal(saved.account.token,ACCOUNT.token); assert.equal(postCalls().length,0)
   assert.equal(calls.some(c=>c.key.includes('settings/public')),false)
   if(isGroup)assert.equal(recalls.length,1)
  }
 })
 await test('旧 Cookie 添加入口给新令牌指令，不建错账号、不发网络请求', async () => {
  reset(); const replies=[]
  const e={user_id:20002,self_id:10000,isGroup:false,sender:{nickname:'fake'},msg:`#中转添加cookie ${ACCOUNT.baseUrl} FAKE_SESSION 8`}
  const core=new RelayCheckinCore({e,reply:async text=>replies.push(String(text))})
  await core.addCookie()
  assert.match(replies.join('\n'),/#中转添加 https:\/\/anyrouter\.top/)
  assert.equal(calls.length,0)
 })
 await test('旧 session 签到和余额查询不访问网络、不宣称成功', async () => {
  reset()
  const a = {...ACCOUNT,authMode:'session'}
  const r=await adapter.checkin(a)
  assert.equal(r.ok,false); assert.match(r.msg,/旧 session/)
  assert.equal((await adapter.userInfo(a)).ok,false)
  assert.equal(calls.length,0)
  const row=await checkinAccount(a)
  assert.equal(row.status,'fail'); assert.equal(a.lastCheckinAt,undefined); assert.equal(calls.length,0)
 })
 await test('账号未声明 token 鉴权时，不把旧凭据当成新访问令牌', async () => {
  reset(); const a={...ACCOUNT}; delete a.authMode
  assert.equal((await adapter.checkin(a)).ok,false); assert.equal(calls.length,0)
 })
 await test('用户信息认证失败不发 POST，给中文重绑提示', async () => {
  reset(); routes[SELF]={status:401,body:{success:false,message:ACCOUNT.token}}
  const r=await adapter.checkin(ACCOUNT)
  assert.equal(r.ok,false); assert.match(r.msg,/访问令牌/); assert.equal(r.msg.includes(ACCOUNT.token),false); assert.equal(postCalls().length,0)
 })
 await test('签到状态认证或权限失败不发 POST', async () => {
  reset(); routes[STATUS]={status:403,body:{success:false}}
  const r=await adapter.checkin(ACCOUNT)
  assert.equal(r.ok,false); assert.equal(postCalls().length,0)
 })
 await test('签到状态缺少 checked_in_today 时安全拒绝领取', async () => {
  reset({success:true,data:{stats:{}}})
  const r=await adapter.checkin(ACCOUNT)
  assert.equal(r.ok,false); assert.match(r.msg,/签到状态/); assert.equal(postCalls().length,0)
 })
 await test('状态显示已签到时跳过 POST 并读取当日真实奖励', async () => {
  reset(state(true,1250000))
  const r=await adapter.checkin(ACCOUNT)
  assert.equal(r.ok,true); assert.equal(r.already,true); assert.equal(r.awardQuota,1250000); assert.equal(postCalls().length,0)
 })
 await test('执行器同样跳过已签 POST，余额与历史状态正确', async () => {
  reset(state(true,500000)); const a={...ACCOUNT}
  const r=await checkinAccount(a)
  assert.equal(r.status,'already'); assert.equal(r.award,'今日 +$1.00'); assert.equal(r.balance,'$5.00'); assert.ok(a.lastCheckinAt); assert.equal(postCalls().length,0)
 })
 await test('新签到只 POST 新路径一次，读取响应奖励', async () => {
  reset()
  const r=await adapter.checkin(ACCOUNT)
  assert.equal(r.ok,true); assert.equal(r.already,false); assert.equal(r.awardQuota,500000)
  assert.equal(postCalls().length,1); assert.equal(postCalls()[0].key,POST)
  assert.equal(postCalls()[0].headers.Cookie,undefined)
  assert.equal(calls.some(c=>c.key.includes('sign_in')),false)
 })
 await test('持久化的旧默认 signPath 也迁移到新路径', async () => {
  reset(); await adapter.checkin({...ACCOUNT,signPath:'/api/user/sign_in'})
  assert.equal(postCalls().length,1); assert.equal(postCalls()[0].key,POST)
 })
 await test('显式自定义签到路径用于状态与提交', async () => {
  reset(); const a={...ACCOUNT,signPath:'/api/user/custom-checkin'}
  const url='https://anyrouter.top/api/user/custom-checkin'
  routes[`GET ${url}?month=${month}`]={body:state(false)}; routes[`POST ${url}`]={body:{success:true}}
  const r=await adapter.checkin(a); assert.equal(r.ok,true); assert.equal(postCalls().length,1); assert.equal(postCalls()[0].key,`POST ${url}`)
 })
 await test('POST 响应丢失只查状态复核，不重发领取', async () => {
  reset(); let reads=0
  routes[STATUS]=()=>({body:state(++reads>1,2000000)})
  routes[POST]=()=>{throw new Error('simulated lost response')}
  const r=await adapter.checkin(ACCOUNT)
  assert.equal(r.ok,true); assert.equal(r.confirmed,true); assert.equal(r.awardQuota,2000000); assert.equal(postCalls().length,1)
 })
 await test('响应丢失且仍未签到，不记成功，即使余额上涨', async () => {
  reset(); let reads=0
  routes[SELF]=()=>({body:user(++reads>1?6000000:2500000)})
  routes[POST]=()=>{throw new Error('simulated lost response')}
  const r=await adapter.checkin(ACCOUNT)
  assert.equal(r.ok,false); assert.equal(r.uncertain,true); assert.equal(postCalls().length,1)
 })
 await test('非 JSON POST 响应只能状态复核，不打开浏览器重发', async () => {
  reset(); routes[POST]={html:'<html>WAF</html>'}
  const r=await adapter.checkin(ACCOUNT)
  assert.equal(r.ok,false); assert.equal(r.uncertain,true); assert.equal(postCalls().length,1)
 })
 await test('复核状态网络失败不覆盖原未确认结果', async () => {
  reset(); let reads=0
  routes[STATUS]=()=>{if(++reads>1)throw new Error('status unavailable');return {body:state(false)}}
  routes[POST]=()=>{throw new Error('simulated lost response')}
  const r=await adapter.checkin(ACCOUNT)
  assert.equal(r.ok,false); assert.equal(r.uncertain,true); assert.equal(postCalls().length,1)
 })
 await test('成功 POST 后余额查询失败不洗掉已确认签到', async () => {
  reset(); let reads=0
  routes[SELF]=()=>{if(++reads>1)throw new Error('balance unavailable'); return {body:user()}}
  const r=await adapter.checkin(ACCOUNT)
  assert.equal(r.ok,true); assert.equal(postCalls().length,1)
 })
 await test('领取返回 401 时不使用服务器回显的 token', async () => {
  reset(); routes[POST]={status:401,body:{success:false,message:ACCOUNT.token}}
  const r=await adapter.checkin(ACCOUNT)
  assert.equal(r.ok,false); assert.match(r.msg,/访问令牌/); assert.equal(r.msg.includes(ACCOUNT.token),false); assert.equal(postCalls().length,1)
 })
 await test('只读余额禁用浏览器时不会因 WAF 拉起浏览器', async () => {
  reset(); routes[SELF]={html:'<html>WAF</html>'}
  const r=await adapter.userInfo(ACCOUNT,{allowBrowser:false})
  assert.equal(r.ok,false); assert.match(r.msg,/不打开浏览器/); assert.equal(calls.length,1)
 })
 await test('未迁移镜像仍走 session + sign_in，WAF 缓存不串号', async () => {
  reset(); const a={...ACCOUNT,baseUrl:'https://legacy.anyrouter.example',authMode:'session',token:'FAKE_LEGACY_SESSION'}
  const original=adapter.ensureCookies
  adapter.ensureCookies=async()=>({ok:true,cookieHeader:'session=OTHER_ACCOUNT; acw_sc__v2=FAKE_WAF'})
  try {
   routes['GET https://legacy.anyrouter.example/api/user/self']={body:user()}
   routes['POST https://legacy.anyrouter.example/api/user/sign_in']=opts=>{
    assert.equal(opts.headers.Cookie,'session=FAKE_LEGACY_SESSION; acw_sc__v2=FAKE_WAF')
    assert.equal(opts.headers.Authorization,undefined)
    return {body:{success:true,data:{quota_awarded:500000}}}
   }
   const r=await adapter.checkin(a)
   assert.equal(r.ok,true); assert.equal(r.awardQuota,500000); assert.equal(postCalls().length,1)
   assert.equal(calls.some(c=>c.key.includes('/checkin')),false)
  } finally {adapter.ensureCookies=original}
 })
 await test('同 ID 更新旧绑定且保留定时开关与原记录，不追加重复账号', async () => {
  const e={user_id:10001,self_id:10000,sender:{nickname:'fake-user'}}
  upsertAccount(e,{...ACCOUNT,authMode:'session',token:'OLD_FAKE_SESSION',auto:false,lastBalance:'$4.00'})
  const r=upsertAccount(e,{...ACCOUNT})
  assert.equal(r.updated,true); assert.equal(r.account.auto,false); assert.equal(r.account.lastBalance,'$4.00'); assert.equal(getEntry(e).accounts.length,1)
 })
 for (const [encoding,encode] of [['gzip',gzipSync],['deflate',deflateSync],['br',brotliCompressSync]]) {
  await test(`代理 ${encoding} 压缩响应可正确解析`,async()=>{
   const text=JSON.stringify({success:true,data:{version:'FAKE_TEST'}})
   assert.equal(await decodeProxyResponse(encode(Buffer.from(text)),encoding),text)
  })
 }
 await test('代理支持 identity、大小写、链式压缩和清晰解压错误',async()=>{
  const plain=Buffer.from('{"success":true}')
  assert.equal(await decodeProxyResponse(plain,'identity'),plain.toString())
  assert.equal(await decodeProxyResponse(gzipSync(plain),'GZIP'),plain.toString())
  assert.equal(await decodeProxyResponse(brotliCompressSync(gzipSync(plain)),'gzip, br'),plain.toString())
  await assert.rejects(decodeProxyResponse(Buffer.from('not gzip'),'gzip'),/解压失败/)
  await assert.rejects(decodeProxyResponse(plain,'unknown'),/不支持/)
 })
 assert.equal(logs.join('\n').includes(ACCOUNT.token),false,'日志不能包含假令牌，真实凭据同样不能输出')
 console.log(`AnyRouter New API ${passed} 组隔离回归通过`)
} finally {
 disposeBinds()
 global.fetch=realFetch
 if(fs.existsSync(DATA))fs.rmSync(DATA,{recursive:true,force:true})
}