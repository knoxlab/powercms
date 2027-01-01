const {chromium}=require('playwright-core');
const fs=require('node:fs'), assert=require('node:assert/strict');
const {randomUUID,randomBytes,createHash}=require('node:crypto');
const base='http://127.0.0.1:8080', phase=process.argv[2], proof=process.env.PROOF;
const headline='Published from Linux 12.0.3', initial='Unpublished draft';
async function api(page,path,data,method=data?'POST':'GET') {
  const r=await page.request.fetch(base+'/api/v1'+path,{method,data,timeout:120000});
  const txt=await r.text();
  if(!r.ok()) throw Error(method+' '+path+' '+r.status()+' '+(path.includes('login')?'':txt.slice(0,240)));
  return txt?JSON.parse(txt):null;
}
async function login(p,username,password) {
  const result=await api(p,'/auth/backend/login',{username,password});
  assert(result.authenticated && result.username===username);
  console.log('PASS authenticated',username);
}
async function prepare(p){
  const site=await api(p,'/sites',{siteKey:'linux-qa',name:'Linux acceptance'});
  const root='/sites/'+site.id;
  const call=(path,...args)=>api(p,root+path,...args);
  async function createModel(code,objectType){
    const isPage=objectType==='PAGE';
    const item=await call('/content-types',{code,name:code,objectType,templateType:objectType,
      displayTemplate:isPage?'/templates/journal.ftl':undefined,
      fields:isPage?[]:[{code:'headline_s',name:'Headline',fieldType:'STRING',sortOrder:10,required:true}]});
    if(item.status!=='PUBLISHED')await call('/content-types/'+item.id+'/publish',{});
    return item.id;
  }
  const pageType=await createModel('journal','PAGE');
  const type=await createModel('journal_block','COMPONENT');
  const code='<section style="padding:32px;background:#dceffa"><h2>${editableText("headline_s","plain","text")?no_esc}</h2></section>';
  const c=await call('/visual/containers',{name:'Editorial',config:JSON.stringify({type:'CONTENT',maxContents:4}),containerStructures:[{structureId:type,sortOrder:0,code}]});
  const layoutJson=JSON.stringify({mode:'VISUAL',rows:[{boxes:[{width:12,zoneKeys:['news']}]}]});
  const t=await call('/visual/templates',{name:'Journal',layoutJson});
  await call('/visual/templates/'+t.id+'/zones',{zoneKey:'news',sortOrder:0,containerId:c.id});
  await call('/visual/templates/'+t.id+'/publish',{message:'QA layout'});
  const route='/linux-journal';
  const draft=await call('/contents',{title:'Linux Journal',routePath:route,contentTypeId:pageType,templatePath:'/templates/journal.ftl',fieldValues:'{}'});
  const path=root+'/pages/'+draft.id+'/composition';
  const data={headline_s:initial};
  await api(p,path,{templateId:t.id,expectedVersion:0,zones:{news:[{id:randomUUID(),kind:'EMBEDDED',title:'Headline',componentTypeId:type,data,additionalModel:{},order:0}]}},'PUT');
  console.log('PASS site, model, container, template and draft',draft.id);
  return {id:draft.id,site:site.id,root,path,route};
}
async function edit(p,s){
  await p.addInitScript(id=>localStorage.setItem('powercms.siteId',id),s.site);
  await p.goto(base+'/pages/editor?pageId='+s.id);
  const frame=p.frameLocator('iframe[title="uve-canvas"]');
  const node=frame.locator('h2 [contenteditable]').first();
  await node.filter({hasText:initial}).waitFor();
  await p.locator('.uve-visual-loading').waitFor({state:'hidden'});
  await node.click();
  await node.press('Control+a');
  await p.keyboard.insertText(headline);
  const [response]=await Promise.all([
    p.waitForResponse(r=>new URL(r.url()).pathname.endsWith(s.path)&&r.request().method()==='PUT'),
    frame.locator('body').click({position:{x:2,y:2}})]);
  assert(response.ok(), 'UVE save HTTP '+response.status());
  await p.reload();
  await node.filter({hasText:headline}).waitFor();
  await p.screenshot({path:proof+'/editor.png'});
  console.log('PASS Chromium UVE inline edit, automatic save and reload');
}
async function publish(browser,p,s){
  const role=(await api(p,'/roles')).find(r=>r.code==='reviewer');
  assert(role,'reviewer role');
  const username='linux-review',password='Qa@9'+randomBytes(16).toString('hex');
  const user=await api(p,'/users',{username,password,displayName:'QA Reviewer',kind:'BACKEND'});
  await api(p,'/users/'+user.id+'/roles',{roleCode:role.code,siteId:s.site});
  const wf=await api(p,s.root+'/workflows',{name:'Linux review',transitions:[{sourceStatus:'DRAFT',targetStatus:'PUBLISHED',allowedRoleId:role.id,requiredComment:true,minApprovers:1,sortOrder:0}]});
  await api(p,'/workflows/'+wf.id+'/publish',{});
  const task=await api(p,'/contents/'+s.id+'/submit',{workflowId:wf.id,targetStatus:'PUBLISHED',assignee:username});
  const reviewer=await browser.newPage();
  await login(reviewer,username,password);
  await api(reviewer,'/tasks/'+task.id+'/approve',{comment:'Verified Linux page'});
  console.log('PASS submitted, approved by separate reviewer');
}
async function run(browser){
  const p=await browser.newPage({viewport:{width:1440,height:900}});
  p.on('pageerror',e=>console.log('Browser error',e.name));
  p.on('response',r=>{if(r.status()>=400)console.log('HTTP',r.status(),new URL(r.url()).pathname)});
  const password=fs.readFileSync('config/application.properties','utf8').match(/^powercms.identity.factory-password=(.+)$/m)[1];
  await login(p,'admin',password);
  const first=phase==='first';
  const s=first?await prepare(p):JSON.parse(fs.readFileSync('../state.json','utf8'));
  const guest=await browser.newPage();
  const url=base+'/api/v1/delivery/sites/'+s.site+'/pages?route='+encodeURIComponent(s.route);
  if(first){
    await edit(p,s);
    const before=await guest.request.get(url);
    assert([403,404].includes(before.status()) && !(await before.text()).includes(headline),'draft visible');
    console.log('PASS unpublished route unavailable',before.status());
    await publish(browser,p,s);
  }
  const item=await api(p,'/contents/'+s.id);
  assert.equal(item.status,'PUBLISHED');
  assert(item.currentVersion>0);
  const composition=await api(p,s.path);
  assert.equal(composition.zones.news[0].data.headline_s,headline);
  const result=await guest.goto(url);
  assert.equal(result.status(),200);
  assert.equal(result.headers()['x-powercms-page-id'],s.id);
  assert.equal(result.headers()['x-powercms-page-version'],String(item.currentVersion));
  assert.equal((await guest.locator('h2').first().innerText()).trim(),headline);
  assert(!(await guest.locator('body').innerText()).includes(initial));
  await guest.screenshot({path:proof+'/'+phase+'.png'});
  const check={page:item.id,route:item.routePath,version:item.currentVersion,composition:composition.version,html:createHash('sha256').update(await result.body()).digest('hex')};
  assert.equal(check.page,s.id);
  assert.equal(check.route,s.route);
  console.log('PASS anonymous page',check);
  if(first)fs.writeFileSync('../state.json',JSON.stringify({...s,check}));
  else {assert.deepEqual(check,s.check);console.log('PASS persisted page, composition, release and HTML');}
}
(async()=>{
  const browser=await chromium.launch({executablePath:'/usr/bin/google-chrome',headless:true});
  try{await run(browser)}finally{await browser.close()}
})().catch(e=>{console.error(e.message.split('Call log:')[0].replace(/Pc9@[0-9a-f]+/ig,'[redacted]'));process.exitCode=1});
