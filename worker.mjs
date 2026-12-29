import {check,validate,render,sources} from './scripts/render.mjs'
const headers={'Cache-Control':'private, no-store','X-Content-Type-Options':'nosniff','Referrer-Policy':'no-referrer'}
const reply=(status,body=null,type='text/plain',extra={})=>new Response(body,{status,headers:{...headers,'Content-Type':type+'; charset=utf-8',...extra}})
const hash=async str=>new Uint8Array(await crypto.subtle.digest('SHA-256',new TextEncoder().encode(str)))
async function allowed(value,secret){
  return !!secret && secret.length>=32 && !!value && crypto.subtle.timingSafeEqual(await hash(value),await hash(secret))
}
async function verify(b){
  validate(b)
  const {version,...payload}=b
  const sum=Array.from(await hash(JSON.stringify(payload)),x=>x.toString(16).padStart(2,'0')).join('')
  check(sum===version)
}
async function update(req,env,which){
  const templates=which==='templates', bucket=templates?env.TEMPLATES:env.PRIVATE
  const key=templates?'templates.json':'providers.json'
  const prior=await bucket.get(key), state=prior?await prior.json():{}
  let current
  try{
    if(req.method==='POST')current=state.previous
    else{
      const text=await req.text()
      if(text.length>1000000)return reply(413)
      current=JSON.parse(text)
    }
    if(templates)await verify(current)
    else sources(current)
  }catch{return reply(422)}
  if(JSON.stringify(state.current)===JSON.stringify(current))return reply(200,'unchanged')
  // A single conditional R2 write commits both client formats and the previous version.
  const saved=await bucket.put(key,JSON.stringify({current,previous:state.current}),{
    onlyIf:prior?{etagMatches:prior.etag}:{etagDoesNotMatch:'*'}
  })
  return saved?reply(200,'saved'):reply(409)
}
export default {
 async fetch(req,env){
  try{
    const u=new URL(req.url)
    if(u.protocol!=='https:'||u.search)return reply(400)
    const admin=u.pathname.match(/^\/admin\/(templates|providers)(\/rollback)?$/)
    if(admin){
      const token=req.headers.get('Authorization')?.match(/^Bearer (\S+)$/)?.[1]
      if(!await allowed(token,admin[1]==='templates'?env.PUBLISH_TOKEN:env.PROVIDER_TOKEN))return reply(403)
      if(req.method!==(admin[2]?'POST':'PUT'))return reply(405)
      return await update(req,env,admin[1])
    }
    const m=u.pathname.match(/^\/([a-zA-Z0-9_-]+)\/(mihomo\.yaml|shadowrocket\.conf)$/)
    if(!m)return reply(404)
    if(!['HEAD','GET'].includes(req.method))return reply(405)
    const tokens=(env.DOWNLOAD_TOKENS??'').split(',')
    if(!(await Promise.all(tokens.map(t=>allowed(m[1],t)))).some(Boolean))return reply(403)
    const mobile=m[2]==='shadowrocket.conf'
    const state=await (await env.TEMPLATES.get('templates.json')).json()
    const input=mobile?null:(await (await env.PRIVATE.get('providers.json')).json()).current
    for(const b of [state.current,state.previous]){
      if(!b)continue
      try{
        await verify(b)
        const text=mobile?b.mobile:render(b,input)
        return reply(200,req.method==='HEAD'?null:text,mobile?'text/plain':'text/yaml',{'X-Template-Version':b.version})
      }catch{}
    }
    return reply(503)
  }catch{return reply(503)}
 }
}
