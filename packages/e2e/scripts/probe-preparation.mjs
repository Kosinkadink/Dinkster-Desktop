import {chromium,request,expect} from '@playwright/test'
import {join,resolve} from 'node:path'
import {readFile,writeFile,mkdir,stat} from 'node:fs/promises'
import {randomUUID} from 'node:crypto'
import {execFileSync} from 'node:child_process'
import assert from 'node:assert/strict'
import {generate} from './pair-project.mjs'
import {cpuEnvironment} from './cpu-environment.mjs'
import pin from '../../desktop/src/environment-tools-release.json' with {type:'json'}
assert.equal(process.env.RUNNER_ENVIRONMENT,'github-hosted')
const mac=process.platform==='darwin',root=join(process.env.RUNNER_TEMP,'prepare-probe'),install=join(root,'installation'),home='http://127.0.0.1:3638'
await mkdir(root)
const report=async text=>console.log('PROBE:',text),json=async p=>JSON.parse(await readFile(p,'utf8'))
const browser=await chromium.launch();const page=await browser.newPage({viewport:{width:1440,height:960}})
const api=await request.newContext({timeout:180000}),get=async path=>{const r=await api.get(home+'/supervisor/'+path);assert.equal(r.status(),200);return r.json()}
const env=process.env;Object.assign(env,cpuEnvironment,{DINKSTER_HOME:join(root,'home'),DINKSTER_DESKTOP_DATA:join(root,'data')})
const diag=`import sys,runpy,traceback
from dinkster_supervisor.desktop_update import DesktopUpdate
from dinkster_supervisor import environment_runtime as rt
release=DesktopUpdate.release
async def observe(self,state):
    if state in ('blocked','failed'):
        e=sys.exception()
        for frame,_ in traceback.walk_tb(e.__traceback__):
            if frame.f_code.co_name=='desktop_engines':
                r=frame.f_locals['record']
                print('DIAG: owner-present,owner-match,state,identity,engine,generation',bool(r.get('homeOwner')),r.get('homeOwner')==self.home.home_id,r['state'],rt._identity_matches(r),bool(r.get('_engineInstance')),r['generation']==rt.read_current(frame.f_locals['root']),flush=True)
        print('DIAG:',state,type(e).__name__,getattr(e,'code',0),self.writers,self.home.setup.busy,self.home.link.state,[(f.name,f.lineno) for f in traceback.extract_tb(e.__traceback__)],flush=True)
    return await release(self,state)
DesktopUpdate.release=observe
runpy.run_module('dinkster_supervisor.home',run_name='__main__')`
const path='packages/desktop/dist/home-process.js',src=await readFile(path,'utf8');const edited=src.replace("'-m', 'dinkster_supervisor.home'",`'-c', ${JSON.stringify(diag)}`);assert.notEqual(src,edited);await writeFile(path,edited)
const {HomeProcess}=await import('../../desktop/dist/home-process.js')
const base='https://releases.dinkster.org/tools/'+pin.label
const h=new HomeProcess({frontend:resolve('packages/app/dist'),dataDirectory:root,desktopVersion:'0.2.11',tools:{manifest:base+'/tools-manifest.json',sha256:pin.manifest.sha256,release:base}})
try{
assert(!await h.status());await h.start();await report('started')
const pair=await readFile('packages/e2e/scripts/replace-pair.mjs','utf8')
const setup=pair.slice(pair.indexOf('  const { plan } = await get('),pair.indexOf('  const before = await generate'))
await new (async()=>{}).constructor('get','install','mac','assert','api','home','expect','readFile','join','json','stat','execFileSync','env','cpuEnvironment','report',setup.replace('import.meta.dirname',JSON.stringify(import.meta.dirname)))(get,install,mac,assert,api,home,expect,readFile,join,json,stat,execFileSync,env,cpuEnvironment,report)
const before=await generate(api,home,install,root,'A');await report('generated '+before.engine)
async function check(at,commit=false){try{await h.update(randomUUID(),'1'.repeat(64),async stop=>{await report(at+' prepared');if(commit)await stop()});await report(at+' '+(commit?'committed':'aborted by test'))}catch(e){await report(at+' refused '+(e.message.startsWith('Home is busy')?'busy':e.name));if(commit)throw e}}
await check('baseline')
const url=new URL((await get('status')).installationFrontend);url.searchParams.set('dinksterProject','default');await page.goto(url.href);await page.getByTestId('graph-canvas').waitFor({timeout:120000});await report('editor')
const review=page.waitForResponse(r=>new URL(r.url()).pathname==='/supervisor/installations/update',{timeout:180000}).catch(()=>null)
await page.getByTestId('updates-navigation').filter({visible:true}).first().click();await check('immediate');const result=await review;await report('review '+result?.status());if(result)await result.finished();await check('reviewed',true)
}finally{await h.stop().catch(()=>{});await api.dispose();await browser.close();for(const line of (await readFile(join(root,'home.log'),'utf8')).split('\n'))if(line.startsWith('DIAG:'))await report(line)}
