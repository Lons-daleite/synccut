import {app,BrowserWindow,ipcMain,dialog,protocol,Menu,shell,type IpcMainInvokeEvent} from 'electron';
import path from 'node:path';
import * as fs from 'node:fs/promises';
import {pathToFileURL} from 'node:url';
import {commandSchema,type Command,type Result} from '../shared/model';
import {exportBlockReason,exportInputs} from '../shared/export';
import {MediaService} from './media';
import {MediaHelper} from './media-helper';
import {ProjectService} from './project-service';
import {parseProject,projectExtension,legacyProjectExtension,projectFileName} from './storage';
import {MatchService} from './match-service';
import {mediaResponse} from './media-response';
import {ExportService} from './export-service';
import {SettingsService} from './settings';
import {cacheKinds,settingsRequestSchema} from '../shared/settings';
import {DialogHistory,type DialogLocation} from './dialog-history';
import {CacheManagement} from './cache-management';
import {prepareBrowserCache} from './browser-cache';
import {CacheStatistics} from './cache-statistics';
import {migrateLegacyCache} from './cache-migration';
import {exists} from './cache-layout';
import {appEnvironment,userDataPath} from './user-data';

const appName=app.getName();
app.setPath('userData',userDataPath(process.env.LOCALAPPDATA??app.getPath('appData')));
if(app.requestSingleInstanceLock()){
 try{
  const browser=prepareBrowserCache(app.getPath('userData'));
  app.setPath('sessionData',browser.directory);
  app.setPath('temp',browser.temporary);
  process.env.TMP=process.env.TEMP=process.env.TMPDIR=browser.temporary;
 }catch(error){
  dialog.showErrorBox(`无法使用${appName}的缓存目录`,String(error));
  app.exit(1);
 }
}else app.exit(0);
protocol.registerSchemesAsPrivileged([{scheme:'yh-media',privileges:{standard:true,secure:true,stream:true,supportFetchAPI:true,corsEnabled:true}}]);
let matcher:MatchService;let exporter:ExportService;let window:BrowserWindow;let service:ProjectService;let settings:SettingsService;let quitting=false;let closing=false;let maintenance=false;
let startingExport=false;
const cache=new CacheManagement(app.getPath('userData'));
const cacheStatistics=new CacheStatistics(cache);
app.on('second-instance',(_event,argv,cwd)=>{if(window&&!window.isDestroyed()){
 if(window.isMinimized())window.restore();window.show();window.focus();
 const file=launchProject(argv,cwd);if(file)void openFromLaunch(file);
}});
const entryUrl=pathToFileURL(path.join(__dirname,'index.html')).href;
const videos=[{name:'视频文件',extensions:['mp4','mov','mkv','webm','m4v','avi','ts','mts']}];
const projects={name:`${appName}工程`,extensions:[projectExtension.slice(1),legacyProjectExtension.slice(1)]};
const openHistory=new DialogHistory(path.join(app.getPath('userData'),'dialog-history.json'));
const mp3Files=[{name:'MP3 音乐',extensions:['mp3']}];
function openContent(key:DialogLocation,options:Electron.OpenDialogOptions){return openHistory.open(key,options,options=>dialog.showOpenDialog(window,options))}
function saveContent(key:DialogLocation,options:Electron.SaveDialogOptions){return openHistory.save(key,options,options=>dialog.showSaveDialog(window,options))}
function trusted(event:IpcMainInvokeEvent){if(event.sender!==window.webContents||event.senderFrame?.url!==entryUrl)throw Error('无效的窗口请求。')}
async function result<T>(fn:()=>Promise<T>):Promise<Result<T>>{try{return {ok:true,value:await fn()}}catch(e:any){return {ok:false,message:e.message??String(e)}}}
async function save(as=false):Promise<boolean>{
 if(!service.project?.referenceAssetId)throw Error('请先导入一个 A 参考视频，再保存正式项目。');
 let file=service.filePath;
 if(as||!file||path.extname(file).toLowerCase()!==projectExtension){
  const original=file&&path.parse(file);
  const defaultPath=projectFileName(as&&original?path.join(original.dir,original.name+' - 副本'+projectExtension):file??path.join(app.getPath('documents'),service.project.name.replace(/[<>:"/\\|?*]/g,'_')));
  const picked=await saveContent('projectSave',{title:as?'工程另存为':'保存工程',defaultPath,filters:[{name:projects.name,extensions:[projects.extensions[0]]}],properties:['showOverwriteConfirmation']});
  if(picked.canceled||!picked.filePath)return false;
  file=projectFileName(picked.filePath);
  if(as&&service.filePath&&path.resolve(file).toLowerCase()===path.resolve(service.filePath).toLowerCase())throw Error('请更换名称或目录，另存为新的工程文件。');
  if(file!==picked.filePath&&await exists(file)){
   const answer=await dialog.showMessageBox(window,{type:'question',message:'覆盖已存在的工程？',detail:file,buttons:['取消','覆盖'],defaultId:0,cancelId:0,noLink:true});
   if(answer.response!==1)return false;
  }
 }
 await service.save(file);await rememberProject();return true;
}
async function rememberProject(){await cache.remember(service.project).catch(error=>console.warn('未能更新缓存工程记录：',error))}
async function confirmUnsaved():Promise<'proceed'|'discard'|'cancel'>{
 if(!service.dirty)return 'proceed';
 const answer=await dialog.showMessageBox(window,{type:'question',title:'保存当前项目',message:`“${service.project?.name}”有未保存的修改。`,buttons:['保存后继续','放弃修改','留在工作台'],defaultId:0,cancelId:2,noLink:true});
 if(answer.response===2)return 'cancel';
 if(answer.response===0)return await save()?'proceed':'cancel';
 return 'discard';
}
async function switchProject(action:()=>Promise<void|boolean>,isRecovery=false){const before=service.project?.id;const answer=await confirmUnsaved();if(answer==='cancel')return;await rememberProject();if(await action()===false)return;if(answer==='discard'&&before&&(!isRecovery||before!==service.project?.id))await service.discardRecovery(before);await rememberProject()}
function launchProject(argv:string[],cwd:string){
 const requested=argv.slice(1).find(value=>!value.startsWith('-')&&[projectExtension,legacyProjectExtension].includes(path.extname(value).toLowerCase()));
 return requested?path.resolve(cwd,requested):null;
}
async function openProjectFile(file:string){
 await switchProject(async()=>{try{await service.open(file)}catch(error){
  try{parseProject(await fs.readFile(file+'.bak','utf8'))}catch{throw error}
  const decision=await dialog.showMessageBox(window,{type:'warning',message:'项目读取失败。找到上次成功保存的版本。',detail:String(error),buttons:['打开上次成功版本','取消'],defaultId:0,cancelId:1,noLink:true});
  if(decision.response===1)return false;await service.openBackup(file);
 }});
}
async function openFromLaunch(file:string){
 try{
  if(maintenance||matcher.active||service.busy)throw Error('请等待当前工作完成后打开工程。');
  await service.run('正在打开工程',async()=>{await openProjectFile(file);await matcher.refresh()});
 }catch(error){void dialog.showMessageBox(window,{type:'error',message:'未能打开工程',detail:String(error)})}
}
async function dispatch(command:Command){
 if(maintenance)throw Error('设置正在处理中，请稍后再操作项目。');
 if(command.type==='exportCancel'){
  if(exporter.task?.projectId===service.project?.id)await exporter.cancel();
  return;
 }
 if(command.type==='exportReveal'||command.type==='exportLog'){
  const task=service.exportTaskFor();
  const file=command.type==='exportLog'&&task?.status==='failed'?task.logPath:command.type==='exportReveal'&&task?.status==='completed'?path.dirname(task.outputPath):null;
  if(file){const error=await shell.openPath(file);if(error)throw Error('无法打开：'+error)}
  return;
 }
 if(command.type==='exportStart'){
  if(exporter.active||startingExport)throw Error('已有导出正在进行。');if(!service.project?.referenceAssetId)throw Error('请先导入 A。');
  startingExport=true;
  try{
  const snapshot=structuredClone(service.project),ext=command.settings.container,input=exportInputs(snapshot);
  await Promise.all(input.assets.filter(asset=>asset.status==='online').map(async asset=>{
   const stat=await fs.stat(asset.path).catch(()=>null);
   if(!stat?.isFile())asset.status='offline';
   else if(stat.size!==asset.fingerprint.size||stat.mtimeMs!==asset.fingerprint.mtimeMs)asset.status='changed';
  }));
  const blocked=exportBlockReason(input);if(blocked)throw Error(blocked);
  const picked=await saveContent('export',{title:'导出成片',defaultPath:path.join(app.getPath('videos'),snapshot.name.replace(/[<>:"/\\|?*]/g,'_')+'.'+ext),filters:[{name:ext.toUpperCase(),extensions:[ext]}],properties:['showOverwriteConfirmation']});if(picked.canceled||!picked.filePath)return;
  let file=picked.filePath;if(!file.toLowerCase().endsWith('.'+ext))file+='.'+ext;let overwrite=false;
  try{await fs.access(file);const answer=await dialog.showMessageBox(window,{type:'question',message:'成功导出后替换这个已有文件？',detail:file,buttons:['保留原文件','替换'],defaultId:0,cancelId:0,noLink:true});if(answer.response!==1)return;overwrite=true}catch(e:any){if(e.code!=='ENOENT')throw e}
  const cleanup=command.clearProjectCache?async()=>{
   if(maintenance||matcher.active||service.busy)return '有任务正在运行，已保留工程缓存';
   maintenance=true;
   try{return await service.run('清理已导出工程缓存',async()=>{
    if(service.project?.id!==snapshot.id||service.project.revision!==snapshot.revision)return '工程状态已改变，已保留缓存';
    const result=await service.media.maintain(async()=>{
     const plan=await cache.plan({kinds:[...cacheKinds],projects:[snapshot.id]},snapshot,snapshot.revision);
     try{return await cache.clear(plan).then(result=>({...result,retained:plan.preview.retained}))}
     finally{for(const group of plan.groups)cacheStatistics.invalidate(group.folder)}
    });
    return [`已清理 ${result.files} 个缓存文件`,result.retained?`保留 ${result.retained} 组共用或仍在使用的缓存`:'',result.failed?`${result.failed} 个文件未能清理`:''].filter(Boolean).join('，')+'。';
   })}finally{maintenance=false}
  }:undefined;
  await exporter.start(snapshot,file,command.settings,overwrite,cleanup);return;
  }finally{startingExport=false}
 }
 if(command.type==='matchCancel'){await matcher.cancel();return}
 if(matcher.active&&command.type!=='save')throw Error('请先取消或等待当前匹配完成。');
 return service.run(['note','enabled'].includes(command.type)?'':'处理中',async()=>{
  switch(command.type){
   case 'timeline':await service.editTimeline(command.edit,command.expectedRevision);break;
   case 'undo':service.undoTimeline(false,command.expectedRevision);break;
   case 'redo':service.undoTimeline(true,command.expectedRevision);break;
   case 'regionStart':await matcher.start(command.expectedRevision,undefined,{region:command.region,unmatchedOnly:command.unmatchedOnly,baseRunId:command.baseRunId});break;
   case 'matchStart':await matcher.start(command.expectedRevision,command.settings,{unmatchedOnly:command.unmatchedOnly,baseRunId:command.baseRunId});break;
   case 'matchResume':await matcher.resume();break;
   case 'reviewCandidate':service.reviewCandidate(command.runId,command.candidateId,command.decision,command.expectedRevision,command.range);break;
   case 'reviewCandidates':service.reviewCandidates(command.runId,command.candidateIds,command.decision,command.expectedRevision,command.range);break;
   case 'generateDraft':await service.recheck();service.generateDraft(command.runId,command.expectedRevision);break;
   case 'switchDraft':service.switchDraft(command.draftId,command.expectedRevision);break;
   case 'new':await switchProject(()=>service.newProject(command.name,settings.volumeDefaults));break;
   case 'open':{
    const picked=await openContent('projectOpen',{title:'打开工程',filters:[projects],properties:['openFile']});if(picked.canceled)return;
    await openProjectFile(picked.filePaths[0]);break;
   }
   case 'save':await save(command.as);break;
   case 'import':{
    service.expect(command.expectedRevision);
    if(command.role==='A'&&service.project?.referenceAssetId)throw Error('当前项目已有 A。替换 A 请新建项目。');
    const picked=await openContent(command.role==='A'?'importA':'importB',{title:command.role==='A'?'选择唯一的 A 参考视频':'添加 B 素材',filters:videos,properties:command.role==='A'?['openFile']:['openFile','multiSelections']});
    if(!picked.canceled)await service.importFiles(command.role,picked.filePaths,command.expectedRevision);break;
   }
   case 'importMusic':await service.importMusic(command.path,command.startUs,command.expectedRevision);break;
   case 'note':service.updateNote(command.assetId,command.note,command.expectedRevision);break;
   case 'enabled':service.updateEnabled(command.assetId,command.enabled,command.expectedRevision);break;
   case 'remove':service.remove(command.assetId,command.expectedRevision);break;
   case 'relink':{
    service.expect(command.expectedRevision);const asset=service.asset(command.assetId);
    const picked=await openContent('relink',{title:'重新关联原素材',filters:asset.role==='music'?mp3Files:videos,properties:['openFile']});
    if(!picked.canceled)await service.relink(command.assetId,picked.filePaths[0],command.expectedRevision);break;
   }
   case 'recover':await switchProject(()=>service.restore(command.id),true);break;
   case 'discardRecovery':{
    const answer=await dialog.showMessageBox(window,{type:'question',message:'删除这份恢复副本？已保存的项目和原素材会保留。',buttons:['保留','删除恢复副本'],defaultId:0,cancelId:0,noLink:true});
    if(answer.response===1)await service.discardRecovery(command.id);break;
   }
   case 'recheck':await service.recheck();break;
  }
  if(['new','open','recover'].includes(command.type))await matcher.refresh();
  if(['import','remove','relink','recheck'].includes(command.type))await rememberProject();
 });
}
async function flushFormEdits(){await new Promise<void>((resolve,reject)=>{const token=crypto.randomUUID();
 const listener=(event:Electron.IpcMainEvent,received:string)=>{if(event.sender!==window.webContents||event.senderFrame?.url!==entryUrl||received!==token)return;clearTimeout(timer);ipcMain.removeListener('yh:flushed',listener);resolve()};
 const timer=setTimeout(()=>{ipcMain.removeListener('yh:flushed',listener);reject(Error('界面尚未完成输入保存，请稍后再退出。'))},5000);
 ipcMain.on('yh:flushed',listener);window.webContents.send('yh:flush',token);
})}
app.whenReady().then(async()=>{
 Menu.setApplicationMenu(null);
 await openHistory.initialize();
 let runtimeRoot=app.getAppPath();
 while(!await fs.access(path.join(runtimeRoot,'runtime','python','python.exe')).then(()=>true,()=>false)){
  const parent=path.dirname(runtimeRoot);if(parent===runtimeRoot)throw Error('缺少本地运行组件。请按运行组件说明准备 runtime 目录。');runtimeRoot=parent;
 }
 const runtime=path.join(runtimeRoot,'runtime');
 settings=new SettingsService(path.join(app.getPath('userData'),'runtime.json'),{ffprobe:path.join(runtime,'ffmpeg','ffprobe.exe'),ffmpeg:path.join(runtime,'ffmpeg','ffmpeg.exe'),python:path.join(runtime,'python','python.exe')});await settings.initialize();
 await cache.initialize();await migrateLegacyCache(cache.layout);
 await cacheStatistics.read();
 const mediaHelper=new MediaHelper();
 const media=new MediaService({...settings.active,cacheDir:cache.layout.root,layout:cache.layout},mediaHelper.run);
 service=new ProjectService(media,path.join(app.getPath('userData'),'recovery'));
 service.onUpdate=state=>{
  if(!window||window.isDestroyed())return;
  window.webContents.send('yh:stateChanged',state);
  window.setTitle(state.project ? `${state.project.name}${state.state.dirty?' · 未保存':''} — ${appName}` : appName);
 };
 await service.initialize();
 matcher=new MatchService(service,{root:cache.layout.tasksRoot,layout:cache.layout,python:settings.active.python,worker:path.join(__dirname,'../worker/match_worker.py')});
 exporter=new ExportService({root:path.join(app.getPath('userData'),'exports'),ffmpeg:media.config.ffmpeg,ffprobe:media.config.ffprobe},task=>service.publishExportTask(task));
 protocol.handle('yh-media',async req=>{try{
  if(!['GET','HEAD'].includes(req.method))return new Response(null,{status:405});
  const u=new URL(req.url),id=decodeURIComponent(u.pathname.slice(1)),asset=service.asset(id),projectId=service.project?.id,assetHash=asset.fingerprint.sha256;
  if(asset.status!=='online')return new Response(null,{status:404});
  if(u.host==='frame'&&u.searchParams.has('v')&&u.searchParams.get('v')!==assetHash)return new Response(null,{status:404});
  const file=u.host==='asset'?asset.path:u.host==='thumb'?await media.thumbnail(asset):u.host==='waveform'?await media.waveform(asset,req.signal):u.host==='frame'&&u.searchParams.has('us')?await media.filmstrip(asset,Number(u.searchParams.get('us')),req.signal):null;
  if(!file)return new Response(null,{status:404});
  if(u.host!=='asset'&&(req.signal.aborted||service.project?.id!==projectId||service.asset(id).fingerprint.sha256!==assetHash))return new Response(null,{status:404});
  if(u.host==='asset'){const stat=await fs.stat(file);if(stat.size!==asset.fingerprint.size||stat.mtimeMs!==asset.fingerprint.mtimeMs){asset.status='changed';service.emit();return new Response(null,{status:409})}}
  return await mediaResponse(file,req);
 }catch{return new Response(null,{status:404})}});
 window=new BrowserWindow({width:1440,height:960,minWidth:1280,minHeight:800,title:appName,backgroundColor:'#edf4f9',show:appEnvironment('HIDE')!=='1',webPreferences:{preload:path.join(__dirname,'preload.cjs'),contextIsolation:true,nodeIntegration:false,sandbox:true,backgroundThrottling:false}});
 window.on('page-title-updated',event=>event.preventDefault());
 window.webContents.setWindowOpenHandler(()=>({action:'deny'}));
 window.webContents.on('will-navigate',(event,url)=>{if(url!==entryUrl)event.preventDefault()});
 window.webContents.session.setPermissionRequestHandler((wc,permission,callback)=>callback(permission==='fullscreen'&&wc===window.webContents&&wc.getURL()===entryUrl));
 ipcMain.handle('yh:update',event=>result(async()=>{trusted(event);return service.update(true)}));
 ipcMain.handle('yh:state',event=>result(async()=>{trusted(event);return service.state()}));
 ipcMain.handle('yh:settings',(event,raw)=>result(async()=>{
  trusted(event);const request=settingsRequestSchema.parse(raw);
  if(request.type==='read')return {state:await settings.state(media)};
  if(request.type==='cacheRead'){
   const saved=await cacheStatistics.read();
   return {cache:saved.updatedAt?saved:await cache.overview(service.project,[])};
  }
  if(request.type==='cacheRefresh')return {cache:await cacheStatistics.refresh(service.project,request.force)};
  if(request.type==='cacheEstimate')return {preview:cacheStatistics.estimate(request.selection)};
  if(request.type==='cacheReveal'){const error=await shell.openPath(cache.layout.root);if(error)throw Error(error);return {}}
  if(maintenance||service.busy||matcher.active||exporter.active)throw Error('请等待当前任务结束后再操作设置。');
  maintenance=true;try{return await service.run('处理设置',async()=>{
   if(request.type==='pick'){const picked=await openContent(request.key,{title:'选择 '+request.key,defaultPath:path.dirname(settings.active[request.key]),properties:['openFile'],filters:[{name:'可执行文件',extensions:['exe']}]});return {picked:picked.canceled?null:picked.filePaths[0]}}
   if(request.type==='check')return {checks:await settings.check(request.paths)};
   if(request.type==='save')return {checks:await settings.save(request.paths),state:await settings.state(media)};
   if(request.type==='saveVolumeDefaults'){await settings.saveVolumeDefaults(request.volumes);return {state:await settings.state(media)}}
   if(request.type==='cacheMove'){
    const picked=await dialog.showOpenDialog(window,{title:'选择新的缓存位置',properties:['openDirectory','createDirectory']});
    if(picked.canceled)return {};
    const answer=await dialog.showMessageBox(window,{type:'question',message:'迁移缓存位置？',detail:path.join(picked.filePaths[0],'SyncCut-cache'),buttons:['取消','迁移'],defaultId:0,cancelId:0,noLink:true});
    if(answer.response!==1)return {};
    const message=await media.maintain(async()=>{
     const message=await cache.move(picked.filePaths[0],app.getPath('sessionData'));
     media.config.cacheDir=cache.layout.root;
     return message;
    });
    cacheStatistics.invalidate(cache.layout.root);
    return {message,cache:await cacheStatistics.read()};
   }
   if(request.type==='cachePreview')return {preview:(await cache.plan(request.selection,service.project)).preview};
   return media.maintain(async()=>{
    const plan=await cache.plan(request.selection,service.project);
    if(!plan.preview.files)return {message:'没有符合条件的缓存。',preview:plan.preview};
     let lastProgress=0;
     try{
      const cleaned=await cache.clear(plan,progress=>{
       const now=Date.now();
       if(progress.processed===0||progress.processed===progress.total||now-lastProgress>=40){
        lastProgress=now;
        window.webContents.send('yh:cacheProgress',progress);
       }
      });
      return {cleaned};
     }finally{
      for(const group of plan.groups)cacheStatistics.invalidate(group.folder);
     }
   });
  })}finally{maintenance=false}
 }));
 ipcMain.handle('yh:command',(event,raw,compact=false)=>result(async()=>{trusted(event);const parsed=commandSchema.safeParse(raw);if(!parsed.success)throw Error('操作参数不正确。');await dispatch(parsed.data);return compact?service.update():service.state()}));
 ipcMain.handle('yh:pickMusic',event=>result(async()=>{trusted(event);const picked=await openContent('importMusic',{title:'选择 MP3 音乐',filters:mp3Files,properties:['openFile']});const file=picked.canceled?undefined:picked.filePaths[0];if(!file)return null;return {path:file,durationUs:(await media.musicInfo(file)).durationUs}}));
 ipcMain.handle('yh:frames',(event,id)=>result(async()=>{trusted(event);if(typeof id!=='string')throw Error('素材 ID 无效。');const asset=service.asset(id);if(asset.status!=='online')throw Error('素材离线。');return media.frames(asset)}));
 window.on('close',event=>{
  if(quitting)return;event.preventDefault();
  if(closing)return;
  if(exporter.active){void dialog.showMessageBox(window,{type:'info',message:'导出正在运行，请完成或取消后再退出。'});return}
  if(matcher.active){void dialog.showMessageBox(window,{type:'info',message:'匹配正在运行，请先在匹配窗口取消任务再退出。'});return}
  if(service.busy){void dialog.showMessageBox(window,{type:'info',message:'正在读取或保存文件，请完成后再退出。'});return}
  closing=true;void flushFormEdits().then(()=>service.run('退出前检查',async()=>{
   const answer=await confirmUnsaved();if(answer==='cancel')return;
   if(answer==='discard')await service.discardCurrent();
   service.dispose();
   await Promise.all([media.maintain(async()=>{}),mediaHelper.close()]);
   quitting=true;window.close();
  })).catch(e=>dialog.showErrorBox('未能退出',e.message)).finally(()=>{closing=false});
 });
 await window.loadFile(path.join(__dirname,'index.html'));
 setImmediate(()=>{void mediaHelper.start().catch(error=>console.warn('媒体后台进程未能预启动：',error.message))});
 const requested=launchProject(process.argv,process.cwd());if(requested)await openFromLaunch(requested);
}).catch(e=>{dialog.showErrorBox(`${appName}启动失败`,String(e));app.exit(1)});
app.on('window-all-closed',()=>app.quit());

