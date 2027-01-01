// 薄组合根：通用生命周期由 shell 提供；监控域仅获得只读历史、只读投影、前置原窗和关闭。
import {launchReadOnlyWindow} from './shell/windows/entries/read-only.ts';
import {createAIMonitorView} from './ai/agent/ai-monitor-view.ts';
import 'katex/dist/katex.min.css';
import './styles/windows/monitor.css';
launchReadOnlyWindow('会话监控',async({backend,rt,lifetime},close)=>{
    const info=await backend.GetStartupMonitorSession();
    if(!info?.sessionId||!['group','session'].includes(info.kind))throw Error('监控目标无效');
    const view=createAIMonitorView({sessionId:info.sessionId,kind:info.kind,workspace:info.workspace,origin:info.origin,
        backend:{AISessionRead:id=>backend.AISessionRead(id),AIGroupRead:id=>backend.AIGroupRead(id)},
        onOpenHome:()=>backend.WindowFocusByName(info.origin),onClose:close,
        onTitle:title=>{document.title=title;void Promise.resolve(rt.WindowSetTitle(title)).catch(e=>console.warn('监控窗标题更新失败',e));}});
    lifetime.add(view.dispose);
    const host=document.createElement('div');
    host.style.height='100%';document.body.append(host);view.mount(host);
});
