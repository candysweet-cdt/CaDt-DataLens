import {createSwitch} from '../../core/ui/public.ts';
import {registerSettingsCloseCheck, noteSettingsWrite} from '../../core/settings/close-settlement.ts';

// 设置树里的行 id（即控件 id）：settings-tree 的风险分级与 app_control 的按权限档路由都认它。
export const AUTO_START_ROW_ID='opt-auto-start';

function mountSwitch(host:HTMLElement):HTMLInputElement {
 const sw=createSwitch({id:AUTO_START_ROW_ID,label:'开机自启',checked:false});
 sw.control.disabled=true;
 sw.control.setAttribute('aria-labelledby','autostart-title');
 sw.control.setAttribute('aria-describedby','autostart-desc');
 host.replaceChildren(sw.element);
 return sw.control;
}

const onOpen=new WeakMap<Document,()=>Promise<void>>();
export function refreshAutoStartOnOpen(doc:Document):void{void onOpen.get(doc)?.();}

// AI 经 app_control 读 / 写设置树时按需就绪。设置页没打开过的窗口里，这一行的系统状态还没读过
// （后台 WebView 启动不碰注册表），控件是禁用的：真要读 / 写它时才读一次，之后复用。
// 写系统启动项是异步的：settled 等在途的那一次落定，调用方据此回读真实结果。
const lazy=new WeakMap<Document,{load:()=>Promise<void>;settled:()=>Promise<void>;commitStatus:()=>Promise<boolean>}>();
export async function loadAutoStartRow(doc:Document|null|undefined):Promise<void>{const row=doc?lazy.get(doc):undefined;if(row)await row.load();}
export function settleAutoStartRow(doc:Document|null|undefined):Promise<void>{return (doc?lazy.get(doc):undefined)?.settled()??Promise.resolve();}

// 退出预检要区分「Promise 已 resolve」与「已真实落盘」：拒写或回读与所选不一致都返回 false。
// 无编辑（saving 已结算且没失败）时立即 true，不引入等待。
export function settleAutoStartForClose(doc: Document): Promise<boolean> {
 return lazy.get(doc)?.commitStatus() ?? Promise.resolve(true);
}

type State={supported:boolean;enabled:boolean;registered:boolean;blocked:boolean;path:string};
type Port={GetAutoStartState?:()=>Promise<unknown>;SetAutoStart?:(enabled:boolean)=>Promise<unknown>};
function state(value:unknown):State{
 if(!value||typeof value!=='object'||!('supported' in value)||typeof value.supported!=='boolean'||!('enabled' in value)||typeof value.enabled!=='boolean'||!('registered' in value)||typeof value.registered!=='boolean'||!('blocked' in value)||typeof value.blocked!=='boolean'||!('path' in value)||typeof value.path!=='string') throw Error('无效的自启动状态');
 return {supported:value.supported,enabled:value.enabled,registered:value.registered,blocked:value.blocked,path:value.path};
}
export function bindAutoStart(doc:Document|undefined, port:Port|null|undefined, flash:(s:string,failed:boolean)=>void,mount=mountSwitch):()=>void{
 if(!doc)return ()=>{};
 const dialog=doc.getElementById('dlg-settings');
 const row=doc.getElementById('set-autostart');
 const host=doc?.getElementById('autostart-control');
 const desc=doc?.getElementById('autostart-desc');
 if(!dialog||!row||!host||!desc||!port?.GetAutoStartState||!port.SetAutoStart) return ()=>{};
 const box=mount(host);
 const read=()=>port.GetAutoStartState!(),write=(on:boolean)=>port.SetAutoStart!(on);
 let revision=0,writing=false,loaded=false,saveFailed=false,last:State|undefined,saving:Promise<void>=Promise.resolve();
 function render(s:State){
  loaded=true;last=s;row!.hidden=!s.supported;box!.disabled=!s.supported||writing;box!.checked=s.registered;
  desc!.textContent=s.blocked&&s.registered?'已登记：'+s.path+'。已被 Windows 禁用；如需恢复，请在系统「启动应用」中启用。':
  s.registered?'已登记：'+s.path+'。登录后只显示托盘图标。':
  s.enabled?'启动项已被移除；不会自动恢复，可在此重新开启。':'Windows 登录后在通知区域运行，不弹出窗口。';
 }
 async function refresh(){
  if(writing) return;
  const epoch=++revision;
  try {const s=state(await read());if(epoch===revision)render(s);}
  catch {if(epoch===revision){row!.hidden=false;box!.disabled=true;desc!.textContent='暂时无法读取自启动状态，重新进入此窗口可重试。';}}
 }
 // 保存流程记进 saving：app_control 写入后等它落定再回读（settleAutoStartRow）。
 box.addEventListener('change',()=>{saving=save();});
 async function save(){
  if(writing||!last)return;
  ++revision; writing=true;box.disabled=true;
  const requested=box.checked;
  noteSettingsWrite();
  try {
   const committed=state(await write(requested));
   if(!committed.supported || committed.enabled!==requested || committed.registered!==requested) {
    throw new Error('系统返回的自启动状态与所选值不一致');
   }
   saveFailed=false;
   render(committed);
  } catch(e) {
   saveFailed=true;
   render(last);
   flash('自启动设置未能保存：'+String(e),true);
  }
  finally{writing=false;await refresh();}
 }
 // Headless/background WebViews share the markup: do not touch registry there.
 const refreshVisible=async()=>{if(!dialog.classList.contains('hidden'))await refresh();};
 onOpen.set(doc,refreshVisible);
 doc.defaultView?.addEventListener('focus',refreshVisible);
 void refreshVisible();
 lazy.set(doc,{load:async()=>{if(!loaded)await refresh();},settled:()=>saving,commitStatus:async()=>{
  const current=saving;
  await current;
  return current===saving && !saveFailed;
 }});
 const unregister=registerSettingsCloseCheck('settings-autostart',()=>settleAutoStartForClose(doc));
 return () => unregister();
}
