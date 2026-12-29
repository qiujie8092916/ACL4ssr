import './names.mjs'
import {Miniflare} from 'miniflare'
import {build} from 'esbuild'
import {parse} from 'yaml'
import {readFileSync,writeFileSync} from 'node:fs'
import {randomBytes,createHash} from 'node:crypto'
import assert from 'node:assert/strict'
const read=p=>readFileSync(p,'utf8')
const bundle=JSON.parse(read('dist/bundle.json'))
const {providers}=JSON.parse(read('examples/providers.example.json'))
const key=()=>randomBytes(32).toString('hex')
const pub=key(),admin=key(),client=key()
const {outputFiles}=await build({entryPoints:['worker.mjs'],bundle:true,platform:'browser',format:'esm',write:false})
let attempts=0
const mf=new Miniflare({modules:true,script:outputFiles[0].text,compatibilityDate:'2026-06-01',
  r2Buckets:['TEMPLATES','PRIVATE'],bindings:{PUBLISH_TOKEN:pub,PROVIDER_TOKEN:admin,DOWNLOAD_TOKENS:client},
  outboundService:()=>{attempts++;return new Response(null,{status:403})}})
let count=0
async function request(path,status,options={}){
  const r=await mf.dispatchFetch('https://offline.test/'+path,options)
  const text=await r.text()
  assert.equal(r.status,status,path.split('/').at(-1)+' '+r.status)
  assert.match(r.headers.get('cache-control'),/no-store/)
  count++
  return text
}
const put=(kind,data,status=200,token=kind==='templates'?pub:admin)=>request('admin/'+kind,status,{method:'PUT',headers:{authorization:'Bearer '+token},body:JSON.stringify(data)})
const rollback=(kind,token)=>request('admin/'+kind+'/rollback',200,{method:'POST',headers:{authorization:'Bearer '+token}})
const get=(name='mihomo.yaml',status=200)=>request(client+'/'+name,status)
const make=n=>({providers:providers.slice(0,n).map(p=>({...p,enabled:true}))})
const sign=({version,...payload})=>({version:createHash('sha256').update(JSON.stringify(payload)).digest('hex'),...payload})
try{
  await get('mihomo.yaml',503)
  await put('templates',bundle,403,client)
  await put('providers',make(1),403,pub)
  await put('templates',bundle)
  assert.equal(await get('shadowrocket.conf'),read('dist/shadowrocket.conf'))
  await get('mihomo.yaml',503)
  await request('bad/mihomo.yaml',403)
  await request(client+'/mihomo.yaml',405,{method:'POST'})
  for(const n of [1,2,3]){
    await put('providers',make(n))
    const text=await get(), cfg=parse(text)
    assert.equal(text,read('dist/mihomo-'+n+'.yaml'))
    const names=providers.slice(0,n).map(p=>p.name)
    assert.deepEqual(Object.keys(cfg['proxy-providers']),names)
    for(const g of cfg['proxy-groups'].filter(g=>g.use))assert.deepEqual(g.use,names)
    for(const k of ['dns','tun','rules','rule-providers'])assert.deepEqual(cfg[k],bundle.desktop[k])
    assert.equal(cfg['proxy-providers'][names[0]].url,providers[0].url)
    for(const p of providers.slice(0,n))assert.equal(cfg['proxy-providers'][p.name].override?.['additional-prefix'],p.prefix)
    if(n===3)assert.equal(cfg['proxy-providers'].third.interval,3600)
    console.log('OK dynamic',n)
  }
  await put('providers',{providers})
  const old=await get()
  assert.equal(old,read('dist/mihomo.yaml'))
  for(const list of [[{...providers[0],prefix:123}],[{...providers[0],prefix:'bad\n'}],[],[providers[2]],[providers[0],providers[0]],[{...providers[0],url:'http://bad.invalid/sub'}],[{...providers[0],path:'../bad'}],[providers[0],{...providers[1],path:providers[0].path}]]){
    await put('providers',{providers:list},422)
    assert.equal(await get(),old)
  }
  const changed=make(2)
  changed.providers[1].url='https://new.invalid/sub'
  await put('providers',changed)
  assert.match(await get(),/new\.invalid/)
  await rollback('providers',admin)
  assert.equal(await get(),old)
  const next=structuredClone(bundle)
  next.desktop['proxy-groups'].find(g=>g.type==='url-test').interval=321
  next.mobile=next.mobile.replace('interval=300','interval=321')
  await put('templates',sign(next))
  const newer=await get()
  assert.notEqual(newer,old)
  assert.equal(await get('shadowrocket.conf'),next.mobile)
  for(const bad of [{},next,sign({...next,mobile:'broken'})]){
    await put('templates',bad,422)
    assert.equal(await get(),newer)
    assert.equal(await get('shadowrocket.conf'),next.mobile)
  }
  await rollback('templates',pub)
  assert.equal(await get(),old)
  assert.equal(await get('shadowrocket.conf'),bundle.mobile)
  const bucket=await mf.getR2Bucket('TEMPLATES')
  await bucket.put('templates.json',JSON.stringify({current:{},previous:bundle}))
  assert.equal(await get(),old)
  await (await mf.getR2Bucket('PRIVATE')).delete('providers.json')
  await get('mihomo.yaml',503)
  assert.equal(await get('shadowrocket.conf'),bundle.mobile)
  assert(!bundle.mobile.includes('.invalid') && !bundle.mobile.includes('[Proxy]'))
  assert.equal(attempts,0)
  console.log('PASS requests',count,'outbound',attempts)
}finally{await mf.dispose()}

