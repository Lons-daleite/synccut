import {_electron as electron} from 'playwright-core';
import assert from 'node:assert/strict';
import * as fs from 'node:fs/promises';
import path from 'node:path';
const root=process.cwd(),out=path.resolve('evidence/m1/desktop-'+Date.now()),fixtures=path.resolve('evidence/m1/fixtures');
await fs.mkdir(out,{recursive:true});await fs.cp(fixtures,path.join(out,'media'),{recursive:true});
const media=path.join(out,'media'),profile=path.join(out,'profile'),project=path.join(out,'M1桌面项目.bidui');
const evidence={scope:'Real Electron application, preload/IPC, FFmpeg and filesystem. Native file pickers supplied by the test; no mocked media or persistence. Hidden window; not human acceptance.',checks:[],errors:[]};
const env={...process.env,SYNCCUT_USER_DATA:profile,SYNCCUT_HIDE:'1',SYNCCUT_DIAGNOSTICS:path.join(out,'media-execution.jsonl')};delete env.ELECTRON_RUN_AS_NODE;
let app,page;
async function launch(packaged=false){
 app=await electron.launch({...(packaged?{executablePath:path.resolve(process.env.SYNCCUT_TEST_EXE??'release/independent/SyncCut.exe'),args:[]}:{args:[root]}),env,timeout:30000});
 page=await app.firstWindow();page.setDefaultTimeout(90000);page.on('pageerror',e=>evidence.errors.push(e.message));page.on('console',m=>{if(m.type()==='error')evidence.errors.push(m.text())});
 await page.waitForSelector('.workspace');
 await app.evaluate(({BrowserWindow})=>BrowserWindow.getAllWindows()[0].setContentSize(1440,900));
 await page.waitForTimeout(200);
}
async function state(){return (await page.evaluate(()=>window.SyncCut.state())).value}
async function waitState(predicate,timeout=30000){const deadline=Date.now()+timeout;while(Date.now()<deadline){const s=await state();if(predicate(s))return s;await page.waitForTimeout(75)}throw Error('Timed out waiting for application state')}
async function waitIdle(){await page.waitForFunction(()=>document.querySelector('.app')?.getAttribute('data-busy')==='false');await waitState(s=>!s.busy);await page.waitForTimeout(80)}
async function openPicker(files){await app.evaluate(({dialog},files)=>{dialog.showOpenDialog=async()=>({canceled:false,filePaths:files})},files)}
async function savePicker(file){await app.evaluate(({dialog},file)=>{dialog.showSaveDialog=async()=>({canceled:false,filePath:file})},file)}
async function screenshot(name){const encoded=await app.evaluate(async({BrowserWindow})=>(await BrowserWindow.getAllWindows()[0].webContents.capturePage()).toPNG().toString('base64'));await fs.writeFile(path.join(out,name+'.png'),Buffer.from(encoded,'base64'))}
async function note(value){const field=page.locator('.properties input');await field.fill(value);await page.locator('.properties .eyebrow').click();await waitIdle()}
try{
 await launch();await screenshot('01-empty');
 await page.getByRole('button',{name:'新建',exact:true}).click();await page.getByLabel('项目名称').fill('M1 桌面审核');await page.getByRole('button',{name:'创建项目',exact:true}).click();
 await page.getByRole('dialog',{name:'导入 A 与 B 素材集合'}).waitFor();
 await openPicker([path.join(media,'A.mp4')]);await page.getByRole('button',{name:'选择 A 视频',exact:true}).click();await waitState(s=>s.project.assets.length===1&&!s.busy);await waitIdle();assert.equal((await state()).project.assets.length,1);
 await openPicker([path.join(media,'left/同名素材.mp4'),path.join(media,'right/同名素材.mp4'),path.join(media,'B24-no-audio.mp4')]);
 await page.getByRole('button',{name:'添加多个视频',exact:true}).click();await waitIdle();
 const firstSourceId=(await state()).project.sourceAssetIds[0];
 assert.ok(firstSourceId);
 assert.equal(await page.getByRole('dialog').locator('.error-text').count(),0);
 await page.waitForFunction(id=>Array.from(document.querySelectorAll('video')).some(video=>
  video.getAttribute('src')===`yh-media://asset/${id}`&&video.readyState>=2),firstSourceId);
 await screenshot('02-imported');
 await page.getByRole('button',{name:'完成',exact:true}).click();await page.locator('.asset-name').nth(0).click();await note('左目录 B，人工备注');
 await page.locator('.source-item input').nth(1).click();await waitState(s=>s.project.assets.filter(a=>a.role==='B')[1].enabled===false);await waitIdle();
 await savePicker(project);await page.getByRole('button',{name:'保存',exact:true}).click();await waitIdle();
 const saved=await state();assert.equal(saved.project.sourceAssetIds.length,3);assert.equal(saved.dirty,false);const left=saved.project.assets.find(a=>a.note==='左目录 B，人工备注');assert.ok(left);
 const sources=saved.project.assets.filter(a=>a.role==='B');assert.notEqual(sources[0].id,sources[1].id);assert.equal(sources[1].enabled,false);
 await page.waitForFunction(()=>Array.from(document.querySelectorAll('video')).every(v=>v.readyState>=2));
 const realVideo=await page.locator('video').evaluateAll(v=>v.map(x=>({width:x.videoWidth,height:x.videoHeight,duration:x.duration,readyState:x.readyState})));assert.equal(realVideo[0].width,640);
 await screenshot('03-workbench');evidence.checks.push({name:'real import/save/metadata',realVideo,ids:sources.map(a=>({id:a.id,name:a.name,path:a.path}))});
 await page.getByRole('button',{name:'A 下一帧',exact:true}).click();await page.waitForTimeout(250);
 const afterFrame=await state();assert.deepEqual(afterFrame.project.clips,saved.project.clips);evidence.checks.push({name:'A frame step does not move clips',time:await page.locator('.frame-controls time').textContent()});
 assert.equal(await page.locator('.frame-controls time').textContent(),'00:00.033');await page.getByRole('button',{name:'A 上一帧',exact:true}).click();await page.waitForTimeout(250);assert.equal(await page.locator('.frame-controls time').textContent(),'00:00.000');
 const before=(await state()).project.revision;await page.locator('.properties input').focus();await page.keyboard.press('Delete');await page.keyboard.press('ArrowRight');assert.equal((await state()).project.revision,before);
 const relocated=path.join(media,'relocated-left.mp4');await fs.rename(path.join(media,'left/同名素材.mp4'),relocated);
 await openPicker([project]);await page.getByRole('button',{name:'打开',exact:true}).click();await waitIdle();assert.equal((await state()).project.assets.find(a=>a.id===left.id).status,'offline');
 await page.locator('.asset-name').nth(0).click();await screenshot('04-offline');
 await openPicker([path.join(media,'right/同名素材.mp4')]);await page.getByRole('button',{name:'重新关联',exact:true}).click();await waitIdle();assert.equal((await state()).project.assets.find(a=>a.id===left.id).status,'offline');assert.match(await page.getByRole('alert').innerText(),/不一致/);await screenshot('05-wrong-relink');
 await openPicker([relocated]);await page.getByRole('button',{name:'重新关联',exact:true}).click();await waitIdle();assert.equal((await state()).project.assets.find(a=>a.id===left.id).path,relocated);
 await page.getByRole('button',{name:'保存',exact:true}).click();await waitIdle();await screenshot('06-relinked');evidence.checks.push({name:'offline, wrong-file rejection, correct relink',id:left.id,relocated});
 // Inspect real rendered geometry at the documented minimum content size and three scale factors.
 const layouts=[];
 for(const factor of [1,1.25,1.5]){
  await app.evaluate(({BrowserWindow},factor)=>{const w=BrowserWindow.getAllWindows()[0];w.setContentSize(Math.round(1280*factor),Math.round(800*factor));w.webContents.setZoomFactor(factor)},factor);await page.waitForTimeout(300);
  const layout=await page.evaluate(()=>{const timeline=document.querySelector('.timeline').getBoundingClientRect(),props=document.querySelector('.properties').getBoundingClientRect();return {width:innerWidth,height:innerHeight,scrollWidth:document.documentElement.scrollWidth,scrollHeight:document.documentElement.scrollHeight,overlap:props.bottom>timeline.top,toolbarOverflow:[...document.querySelectorAll('.header-actions,.timeline-tools,.transport')].some(e=>e.scrollWidth>e.clientWidth),buttons:[...document.querySelectorAll('button:not(.asset-name):not(.clip)')].map(b=>({height:b.getBoundingClientRect().height,font:getComputedStyle(b).fontSize}))}});
  assert.equal(layout.overlap,false);assert.equal(layout.toolbarOverflow,false);assert.ok(layout.scrollWidth<=layout.width);assert.ok(layout.scrollHeight<=layout.height);assert.ok(layout.buttons.every(b=>Math.abs(b.height-32)<1));
  layouts.push({factor,...layout});await screenshot(`07-layout-${factor}`);
 }
 evidence.checks.push({name:'layout at minimum viewport and simulated scale',layouts});
 await app.evaluate(({BrowserWindow})=>{const w=BrowserWindow.getAllWindows()[0];w.webContents.setZoomFactor(1);w.setContentSize(1440,900)});await page.waitForTimeout(200);
 await note('恢复验证：未手动保存的新备注');
 // Production 30-second idle timer, not a mocked or accelerated timer.
 await waitState(s=>s.recoveryAt!==null,37000);
 const recoverable=await state();assert.equal(recoverable.dirty,true);assert.notEqual(JSON.parse(await fs.readFile(project,'utf8')).assets.find(a=>a.id===left.id).note,'恢复验证：未手动保存的新备注');
 await screenshot('08-autosaved');const child=app.process(),mainPid=await app.evaluate(()=>process.pid);const exiting=new Promise(r=>child.once('exit',r));process.kill(mainPid);await exiting;
 evidence.checks.push({name:'terminated actual Electron main process',mainPid,launcherPid:child.pid});
 // The packaged application must load the on-disk recovery written by the development run.
 await launch(true);await page.getByRole('dialog',{name:'项目恢复',exact:true}).waitFor();await screenshot('09-recovery-choice');
 await page.getByRole('button',{name:'恢复',exact:true}).click();await waitIdle();const restored=await state();assert.equal(restored.project.assets.find(a=>a.id===left.id).note,'恢复验证：未手动保存的新备注');assert.equal(restored.dirty,true);
 assert.equal(await app.evaluate(({app})=>app.isPackaged),true);await page.locator('.asset-name').nth(0).click();await screenshot('10-recovered-packaged');
 await page.getByRole('button',{name:'保存',exact:true}).click();await waitIdle();assert.equal((await state()).dirty,false);
 await page.locator('.properties input').fill('输入未失焦直接 Ctrl+S');await page.keyboard.press('Control+s');await waitState(s=>!s.dirty&&s.project.assets.find(a=>a.id===left.id).note==='输入未失焦直接 Ctrl+S');await waitIdle();
 assert.equal(JSON.parse(await fs.readFile(project,'utf8')).assets.find(a=>a.id===left.id).note,'输入未失焦直接 Ctrl+S');evidence.checks.push({name:'focused note Ctrl+S persists latest text',passed:true});
 evidence.checks.push({name:'production 30s autosave, forced main-process termination and packaged recovery',recoveryAt:recoverable.recoveryAt,packaged:true,restoredNote:'恢复验证：未手动保存的新备注'});
 // Real close event must retain dirty data when the user chooses cancel.
 await page.locator('.properties input').fill('关闭取消应保留');
 await app.evaluate(({dialog,BrowserWindow})=>{dialog.showMessageBox=async()=>({response:2,checkboxChecked:false});BrowserWindow.getAllWindows()[0].close()});await waitIdle();assert.equal((await state()).dirty,true);assert.equal((await state()).project.assets.find(a=>a.id===left.id).note,'关闭取消应保留');
 evidence.checks.push({name:'native close cancellation retains unsaved session',passed:true});
 await page.getByRole('button',{name:'保存',exact:true}).click();await waitIdle();
 evidence.success=true;
}catch(e){evidence.success=false;evidence.failure=e.stack;if(page){try{evidence.lastState=await state();evidence.visibleText=await page.locator('body').innerText();await screenshot('failure')}catch{}}throw e}
finally{
 await fs.writeFile(path.join(out,'desktop.json'),JSON.stringify(evidence,null,2));await fs.writeFile('evidence/m1/desktop-latest.json',JSON.stringify({directory:out,...evidence},null,2));
 if(app){try{await app.evaluate(({app})=>app.exit(0))}catch{/* target closes */}}
 console.log(JSON.stringify({directory:out,success:evidence.success,checks:evidence.checks.length,errors:evidence.errors}));
}
