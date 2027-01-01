// 子代理目标适配器。将派单、执行轨迹及顾问问答投影为会话数据。
// 普通子代理可经公共 Composer 收信或续跑，顾问仅供回看。
import {createButton,createConversationView,createIconButton,renderConversationMetrics} from '../../core/ui/public.ts';
import {mountComposerUsage} from '../chat/composer-surface.ts';
import {sessionUsageTotals} from '../usage/ai-usage-ui.ts';
import {createDraftChannel} from '../session/conversation-drafts.ts';
import {bindConversationMessages,mountConversationTab} from '../../core/conversation/conversation-lifecycle.ts';
import {composerControl,composerInputHost} from '../../core/text/composer-editor.ts';
import type {createAIInputStack} from '../chat/ai-input-stack.ts';
import {advisorViewKey,agentLevelText,makeAdvisorTeamNode,projectAdvisorConversation} from '../group/ai-team-model.ts';
import {collectArchiveEvents,type ArchiveEventPage} from '../session/ai-archive-events.ts';
import {replaySessionLog} from '../session/ai-session-store.ts';
import type {AISubagentsDeps} from './ai-subagents.ts';
import {mountAgentHistory} from './agent-history-view.ts';
import {agentDisplayMessage} from './agent-transcript.ts';

type AdvisorArchive = {
    owner: ReturnType<AISubagentsDeps['sessionById']>;
    total: number;
    end: number;
    generation?: string;
    loading?: boolean;
    messages: unknown[];
};

type AgentProjection = {id: string; parentSessionId: string; messages: readonly unknown[]};

export type AgentConversationPorts = {
    /** 渲染和消息操作共享当前投影，不能回落到面板选中的会话。 */
    transcript: {
        render: (body: HTMLElement, session: AgentProjection, keepScroll: boolean) => boolean;
        openTargets?: Parameters<typeof bindConversationMessages>[2]['openTargets'];
        click?: (event: MouseEvent, session: AgentProjection) => void;
        context?: (event: MouseEvent, target: {body: HTMLElement; sessionId: string; projection: AgentProjection}) => void;
    };
    build:ReturnType<typeof createAIInputStack>['sessionPorts']['buildComposer'];
    mountActivity?:(panel:HTMLElement,todos:HTMLDivElement,position:()=>void)=>
        {refresh:(session:any)=>void;dispose:()=>void}|undefined;
};

export function createAgentConversation(ctx:AISubagentsDeps & {agentRegistry:ReadonlyMap<string,any>},extras:any) {
    const {el,flash,sessionById,getSessions,agentRegistry,ensureSessionLoaded,openAgentTab,isFloatWindow}=ctx;
    const {canReviveRecord,subAgents,subAgentRecords,subAgentTranscripts,steerSubAgent,
        reviveSubAgent,resumeAgentRun,stopSubAgentDeep,startSubCompact,
        agentStateBadge,loadAgentTranscript}=extras;
    const transcriptLoads=new Set<string>(), transcriptLoadsFailed=new Set<string>();
    const agentViews=new Set<any>();
    const drafts=createDraftChannel();
    let overlayView:any=null;

    function agentInboxBlock(sub: any) {
        const inbox = sub.inbox || {step: [], turn: [], ask: null};
        const stepN = (inbox.step || []).length;
        const turnN = (inbox.turn || []).length;
        if (!stepN && !turnN && !inbox.ask) return null;
        const lines = [...(inbox.step || []), ...(inbox.turn || [])].slice(0, 3).map((item: any) =>
            (item.from === 'user' ? '用户：' : (item.from === 'subagent' ? '下级：' : '上级：')) +
            String(item.text || '').slice(0, 90));
        const ask = inbox.ask ? '等待主代理回答提问（askId=' + (inbox.ask.askId || '') + '）' : '';
        return {
            key: 'inbox',
            kind: 'inbox',
            title: '收件箱 · 排队 ' + turnN + ' 条 · 插队 ' + stepN + ' 条',
            lines,
            ask,
            // 签名只认可见内容：条数变化而文本相同时不必重写
            text: lines.join('\n') + '|' + ask,
        };
    }

    function project(view:any,source:any,meta:any) {
        const session=source?.session;
        // 旧快照可能遗留收尾轮之前的 streaming 占位。只有当前在飞的回复可以显示动画。
        const active=subAgents.get(view.subId)?.flow?.assistant;
        const messages:any[]=[];
        for(const message of session?.messages || []) {
            if(message.role!=='assistant' || message.status!=='streaming' || message===active) {
                messages.push(agentDisplayMessage(message));
            } else if(message.content || message.reasoning || message.toolCalls?.length) {
                messages.push({...message,status:'done'});
            }
        }
        const history=view.history.project(session,messages);
        if(!messages.length && !history.loading && !subAgents.has(view.subId)) {
            const entries=subAgentTranscripts.get(view.registryKey || view.toolCallId || view.subId) || [];
            for(const entry of entries) {
                if(entry.role==='assistant' || entry.role==='tool') messages.push({
                    role:entry.role, name:entry.name, content:String(entry.text||''), status:entry.status || 'done',
                    arguments:entry.arguments, transcriptOnly:true,
                });
            }
            if(!entries.length) kickTranscriptLoad(view);
        }
        const summary=String(meta?.summary || '').trim();
        const last=messages.at(-1);
        if(summary && (last?.role!=='assistant' || String(last.content).trim()!==summary))
            messages.push({role:'assistant',content:'**最终结论**\n\n'+summary,status:'done'});
        if(!messages.length) {
            const text=history.loading ? '正在读取历史消息…' : source ? '等待子代理开始执行' : transcriptLoads.has(view.subId) && !transcriptLoadsFailed.has(view.subId)
                ? '正在读取磁盘转录…' : '暂无可用的任务记录';
            messages.push({role:'assistant',content:text,status:'done'});
        }
        return {...session,id:view.subId || view.toolCallId,parentSessionId:view.parentSessionId || view.sessionId || 'agent',
            messages,title:view.name,archived:[],changes:history.changes,partialHistory:history.partialHistory};
    }

    function kickTranscriptLoad(view: any) {
        if (!loadAgentTranscript) return false;
        const agentId = String((view && view.subId) || '');
        const sessionId = String((view && (view.agentArtifactDir || view.parentSessionId || view.sessionId)) || '');
        if (!agentId || !sessionId) return false;
        if (transcriptLoads.has(agentId)) return false;
        transcriptLoads.add(agentId);
        Promise.resolve(loadAgentTranscript(sessionId, agentId))
            .then((entries: any) => {
                if (entries && entries.length) {
                    subAgentTranscripts.set(view.registryKey || view.toolCallId || agentId, entries);
                } else {
                    // 没读到：记下来，agentBlocksOf 下次走「没有可显示的转录」的兜底文案
                    transcriptLoadsFailed.add(agentId);
                }
                for(const target of agentViews) if(target.subId===agentId) scheduleAgentViewRender(target);
            })
            .catch(() => {
                transcriptLoadsFailed.add(agentId);
                for(const target of agentViews) if(target.subId===agentId) scheduleAgentViewRender(target);
            });
        return true;
    }
    function storedAgent(view:any) {
        const root=view.agentArtifactDir || view.sessionId;
        if (!root || !view.subId) return null;
        return (sessionById(root) as any)?._agentHistory?.find((row:any)=>row.rootSessionId===root &&
            row.id===view.subId && (!view.toolCallId || [row.key,row.toolCallId].includes(view.toolCallId)));
    }

    function agentStatusMeta(view: any) {
        const {live:sub,record:rec,mismatch}=targetOf(view);
        if(mismatch) return null;
        if (sub) {
            return {
                state: 'running',
                reasoningLevel: sub.session?.reasoningOverride?.level,
                rounds: sub.flow ? sub.flow.roundNo : 0,
                ms: Math.max(0, Date.now() - sub.startedAt),
                tokens: sub.flow && sub.flow.usage ? (Number(sub.flow.usage.totalTokens) || 0) : 0,
                summary: '',
            };
        }
        // 终态记录（含可冷唤醒的 done）：比 registry 与持久化 meta 都新
        if (rec) {
            return {
                state: rec.state,
                reasoningLevel: rec.session?.reasoningOverride?.level,
                rounds: rec.rounds,
                ms: rec.ms,
                tokens: rec.tokens,
                summary: rec.summary,
                mode: rec.mode,
                continuable: rec.continuable,
            };
        }
        const meta=agentRegistry.get(view.registryKey || view.toolCallId);
        if(meta && (!view.subId || meta.subId===view.subId)) return meta;
        const stored=storedAgent(view);
        if (stored) return {...stored,state:stored.state==='running'?'interrupted':stored.state};
        // 内存正文兜底：先扫「打开详情时所在的那个会话」，再扫其余**已载体的**会话
        //（懒加载占位没有正文，扫也扫不到；旧实现会白扫几十个空数组）
        const owner = view && view.sessionId ? sessionById(view.sessionId) : null;
        const order: any[] = [];
        if (owner) order.push(owner);
        for (const session of getSessions()) {
            // _stub 是宿主懒加载时挂在会话对象上的运行时标记（不在 normalizeSession 形状里）
            if (!view.sessionId && session !== owner && !((session as {_stub?: boolean})._stub)) order.push(session);
        }
        for (const session of order) {
            for (const m of session.messages) {
                if(m.role!=='tool' || m.name!=='spawn_agent' || !m.agent) continue;
                if(view.subId && m.agent.id && m.agent.id!==view.subId) continue;
                if(view.toolCallId ? ![m.agent.key,m.toolCallId].includes(view.toolCallId) : m.agent.id!==view.subId) continue;
                view.registryKey=m.agent.key;
                return m.agent;
            }
        }
        // 所属会话还是占位（启动后没点开过它）：只补这一个会话，补完重画一次头部。
        // 一次单文件读，不会变成「为了一个徽标扫全部会话」。
        if (owner && (owner as {_stub?: boolean})._stub) requestAgentRecordHydrate(view, owner);
        return null;
    }

    // 已发起过「补所属会话」的视图（key = subId / toolCallId），避免每次重画都读一次盘
    const agentRecordHydrateTried = new Set();

    function requestAgentRecordHydrate(view: any, session: any) {
        const key = String((view && (view.subId || view.toolCallId)) || '');
        if (!key || agentRecordHydrateTried.has(key)) return;
        agentRecordHydrateTried.add(key);
        Promise.resolve(ensureSessionLoaded(session))
            .then((ok: any) => { if (ok) scheduleAgentViewRender(view); })
            .catch(() => flash('所属会话加载失败',true));
    }

    // 子代理的父级信息（详情头部面包屑 + 标签页 tooltip 共用）：嵌套时父是另一个子代理，
    // 顶层时父是主会话。查不到（记录被 LRU 回收 / 重启后只剩摘要）就退回「父会话」。
    function agentParentInfo(view: any) {
        const sub = view && view.subId ? subAgents.get(view.subId) : null;
        const rec = !sub && view && view.subId ? subAgentRecords.get(view.subId) : null;
        const source = sub || rec || storedAgent(view);
        const depth = (source && source.depth) || (view && view.depth) || 1;
        const parentId = String((source && source.parentSessionId) || (view && view.parentSessionId) || '');
        if (!parentId) return {label: '', depth};
        const parentSub = subAgents.get(parentId);
        if (parentSub && parentSub.name) return {label: parentSub.name, depth, nested: true};
        const parentRec = subAgentRecords.get(parentId);
        if (parentRec && parentRec.name) return {label: parentRec.name, depth, nested: true};
        const parentHistory=storedAgent({...view,subId:parentId,toolCallId:''});
        if (parentHistory) return {label:parentHistory.name,depth,nested:true};
        const parentSession = sessionById(parentId);
        if (parentSession) {
            const title = String(parentSession.title || '').trim() || '新会话';
            return {label: title, depth, nested: false};
        }
        return {label: '父会话', depth};
    }

    function renderAgentHead(view: any, head: any, meta: any) {
        head.textContent = '';
        // 覆盖层没有标签栏，需要一个回主代理的出口；标签页靠关标签即可
        if (view.overlay) {
            const back=createIconButton({icon:'back',appearance:'plain',className:'ai-icon-btn',accessibleName:'返回主代理',tip:'返回主代理'});
            back.addEventListener('click', closeAgentView);
            head.appendChild(back);
        }
        const info = document.createElement('div');
        info.className = 'ai-agent-view-info';
        const nameWrap = document.createElement('span');
        nameWrap.className = 'ai-agent-view-title';
        const nameSpan = document.createElement('span');
        nameSpan.className = 'ai-agent-view-name';
        nameSpan.textContent = view.name;
        nameWrap.appendChild(nameSpan);
        if (meta) nameWrap.appendChild(agentStateBadge(meta.state, meta.advisor?.label));
        const context = document.createElement('span');
        context.className = 'ai-agent-view-context';
        info.append(nameWrap, context);
        head.appendChild(info);
        const parent = agentParentInfo(view);
        if (parent.label) {
            const crumb = document.createElement('span');
            crumb.className = 'ai-agent-view-parent';
            crumb.dataset.tip = (parent.nested ? '父代理 · ' : '所属会话 · ') + parent.label;
            crumb.textContent = parent.label;
            context.appendChild(crumb);
        }
        // 层号走 agentLevelText 单一来源（内部 depth 主代理为 0，人读层号 +1）。
        if (parent.depth >= 1) {
            const lvl = document.createElement('span');
            lvl.className = 'ai-agent-view-depth';
            lvl.dataset.tip = '嵌套层级';
            lvl.textContent = agentLevelText(parent.depth);
            context.appendChild(lvl);
        }
        const {live:liveSub,record,canType,resume}=targetOf(view);
        const metaLine = document.createElement('span');
        metaLine.className = 'ai-agent-view-meta';
        const bits: any[] = [];
        if (meta?.advisor) bits.push(meta.task);
        if (meta?.reasoningLevel) bits.push('思考 ' + meta.reasoningLevel);
        if (meta?.state==='interrupted') bits.push('已中断（进程重启）');
        if (meta && meta.ms) bits.push(Math.max(1, Math.round(meta.ms / 1000)) + 's');
        if (meta && meta.mode === 'background') bits.push('后台');
        if (liveSub && liveSub.compacting) bits.push('压缩中');
        if (record?.continuable===false) {
            if (record.resumeReason && record.state!=='done') bits.push(record.resumeReason);
            else if (!record.session && record.state==='done') bits.push('上下文已回收');
        }
        if (bits.length) {
            metaLine.textContent = bits.join(' · ');
            metaLine.dataset.tip = metaLine.textContent;
            context.appendChild(metaLine);
        }
        // 窄窗收起副标题后仍可从名称查看归属与运行信息。
        nameSpan.dataset.tip = [view.name,...Array.from(context.children,item=>item.textContent)].filter(Boolean).join(' · ');
        if (view.advisor) {
            const archive = view.archive;
            if (archive?.end > 0) {
                const more = createButton({label: archive.loading ? '读取中…' : '更早咨询', appearance: 'plain'});
                more.disabled = archive.loading;
                more.addEventListener('click', () => void readEarlierConsultations(view, archive));
                head.appendChild(more);
            }
            return;
        }
        // 手动压缩入口：运行中 → 请求在下一轮边界执行；done 可续记录 → 立即压缩
        if (resume && !canType) {
            const button=createButton({label:'续跑',appearance:'plain'});
            button.addEventListener('click',()=>{
                if(!agentViews.has(view) || !targetOf(view).resume) return;
                resumeRecord(view,record);
            });
            head.appendChild(button);
        }
        if (liveSub?.state!=='running' && (!record || !canType)) return;
        if (liveSub?.compacting) return;
        const compact=createIconButton({icon:'eraser',appearance:'plain',className:'ai-icon-btn',accessibleName:'压缩上下文',tip:'压缩上下文'});
        compact.addEventListener('click',()=>{
            const current=targetOf(view);
            if(!agentViews.has(view) || !current.canType) return;
            if(current.live && !current.live.compacting){
                current.live.compactRequested=true;
                flash('已请求在本轮结束后压缩');
            } else if(!current.live && current.record && startSubCompact(current.record,{auto:false})){
                flash('已发起压缩');
            }
            renderAgentView(view);
        });
        head.appendChild(compact);
    }

    function targetOf(view:any){
        // HUD 传模型调用 ID，旧标签和流事件使用注册键。两者都必须指向同一父会话的任务。
        const matches=(sub:any)=>(!view.toolCallId || sub.key===view.toolCallId || sub.toolCallId===view.toolCallId)
            && (!view.sessionId || [sub.parentSessionId,sub.rootSessionId].includes(view.sessionId));
        if(!view.subId && view.toolCallId){
            const ids=new Set([...subAgents.values(),...subAgentRecords.values()].filter(matches).map(sub=>sub.id));
            if(ids.size===1) view.subId=ids.values().next().value;
        }
        const live=subAgents.get(view.subId);
        const record=live?null:subAgentRecords.get(view.subId);
        const candidate=live || record;
        if(candidate && !matches(candidate)) return {live:null,record:null,canType:false,resume:false,mismatch:true};
        if(candidate?.key) view.registryKey=candidate.key;
        const canType=live ? live.state==='running' : !!record && canReviveRecord(record).ok;
        const resume=!live && record?.resumeAvailable===true && !!resumeAgentRun;
        return {live,record,canType,resume};
    }

    function updateInput(view:any) {
        const {live,canType,resume}=targetOf(view);
        const port=composerControl(view.input);
        view.ui.root.hidden=!canType;
        port.disabled=!canType;
        port.placeholder=!canType ? ''
            : live ? '给子代理插话…' : resume?'输入新指示或续跑':'发送消息以唤醒子代理';
        const send=view.ui.send;
        send.disabled=!(resume && !port.value.trim()) && (!canType || !port.value.trim());
        const label=resume && !port.value.trim()?'续跑':live?'插话':'唤醒子代理';
        send.dataset.tip=label;
        send.setAttribute('aria-label',label);
        view.stopExtra.hidden=!live;
    }

    function resumeRecord(view:any,record:any){
        const result=resumeAgentRun(record.id);
        if(!result.ok) flash(result.error || '续跑失败',true);
        renderAgentView(view);
    }

    function submit(view:any){
        if(!agentViews.has(view)) return;
        const {live,record,canType,resume}=targetOf(view);
        const port=composerControl(view.input);
        const text=port.value.trim();
        if (!text && resume) {
            return resumeRecord(view,record);
        } else if(text && canType) {
            if(live) {
                const result=steerSubAgent(live,text,{from:'user'});
                flash(result.degraded?'当前轮暂不能插话，已排队':'已插话');
            } else if(!reviveSubAgent(record,text,{from:'user',urgent:true})) {
                flash('唤醒失败，指示已保留',true);
                return;
            }
            port.value='';
            view.publishDraft();
            view.editor.resizeInput();
        }
        renderAgentView(view);
    }

    // 按事件游标向前翻页，页面只留顾问记录。归档换代、切换所属会话或关闭视图后丢弃迟到的结果。
    async function readEarlierConsultations(view:any, archive:AdvisorArchive) {
        if (archive.loading || !agentViews.has(view) || view.archive !== archive) return;
        archive.loading = true;
        const read = (offset:number, count:number) =>
            ctx.backend.AISessionReadArchive(view.sessionId,offset,count) as Promise<ArchiveEventPage>;
        try {
            const head = await read(0,0);
            if (!agentViews.has(view) || view.archive !== archive) return;
            if (archive.generation && archive.generation !== head.generation) {
                archive.messages = [];
                archive.end = head.total || 0;
            }
            archive.generation = head.generation;
            const end = Math.min(archive.end,head.total || 0);
            const start = Math.max(0,end-200);
            const events = await collectArchiveEvents(read,head,start,end,200);
            if (!agentViews.has(view) || view.archive !== archive) return;
            const messages = replaySessionLog(events.join('\n')+'\n').archived || [];
            archive.messages.unshift(...messages.filter((m:any) => m?.role==='tool' && m.name==='consult_advisor'));
            archive.end = start;
        } catch {
            if (agentViews.has(view) && view.archive === archive) flash('顾问历史读取失败，可点击「更早咨询」重试',true);
        } finally {
            archive.loading = false;
            if (view.archive === archive) scheduleAgentViewRender(view);
        }
    }

    function renderAdvisor(view:any) {
        const owner = sessionById(view.sessionId) as (NonNullable<AdvisorArchive['owner']> &
            {_stub?: boolean; _archiveSidecarTotal?: number}) | null;
        const stub = owner?._stub;
        if (stub) requestAgentRecordHydrate(view,owner);
        const total = stub ? 0 : Number(owner?._archiveSidecarTotal) || 0;
        if (view.archive?.owner !== owner || view.archive?.total !== total) {
            view.archive = {owner,total,end:total,messages:[]};
            if (total > 0) void readEarlierConsultations(view,view.archive);
        }
        const node = owner && makeAdvisorTeamNode(owner,owner.advisorModelRef ? extras.advisorModel?.(owner) || '' : '',view.archive.messages);
        renderAgentHead(view,view.head,node);
        const data = projectAdvisorConversation(view.sessionId,node);
        view.projection=data;
        if (!data.messages.length) {
            const box = document.createElement('div');
            box.className = 'ai-empty';
            box.textContent = stub || view.archive.loading ? '正在读取顾问对话…' : view.archive.end
                ? '本页没有咨询记录，可查看更早咨询。' : '暂无顾问咨询记录';
            view.ui.body.replaceChildren(box);
        } else {
            ctx.conversation!.transcript.render(view.ui.body,data,!view.scroll.following());
        }
        view.scroll.update();
    }

    function renderAgentView(view:any){
        if(!agentViews.has(view) || !ctx.conversation) return;
        if(view.advisor) return renderAdvisor(view);
        const {live,record,mismatch}=targetOf(view);
        if(mismatch){
            view.projection=undefined;
            view.history?.sync(null,null);
            updateInput(view);
            view.head.replaceChildren();
            view.ui.stats.classList.add('hidden');
            view.ui.queue.classList.add('hidden');
            view.ui.body.textContent='任务与当前会话不匹配';
            return;
        }
        const meta=agentStatusMeta(view);
        renderAgentHead(view,view.head,meta);
        updateInput(view);
        const stored=storedAgent(view);
        const source=live || record;
        view.history.sync(stored || (source?.session?.summary ? source : null),source?.session);
        const data=project(view,live || record,meta);
        view.projection=data;
        view.summary?.refresh(data);
        const inbox=live && agentInboxBlock(live);
        view.ui.queue.classList.toggle('hidden',!inbox);
        view.ui.queue.textContent=inbox?[inbox.title,...inbox.lines,inbox.ask].filter(Boolean).join(' · '):'';
        renderConversationMetrics(view.ui.statNodes,{rounds:meta?.rounds,total:meta?.tokens});
        if(view.usage?.openStatsPopKind()==='session') view.usage.renderSessionPopover();
        if(view.usage?.openStatsPopKind()==='token') view.usage.renderTokenPopover();
        ctx.conversation.transcript.render(view.ui.body,data,!view.scroll.following());
        view.scroll.update();
    }

    function scheduleAgentViewRender(view: any) {
        view.lifecycle.schedule(300);
    }

    // 子代理状态事件带的是它的注册表 key（见 listAgentsForHud 的 toolCallId: sub.key）
    function refreshAgentViewIfOpen(agentKey: any) {
        if (!agentKey) return;
        for (const view of agentViews) {
            if (view.registryKey === agentKey || view.toolCallId === agentKey || subAgents.get(view.subId)?.key===agentKey) scheduleAgentViewRender(view);
        }
    }


    function mountAgentView(root:HTMLElement,spec:any) {
        if(!root || !ctx.conversation) return null;
        unmountAgentView(root);
        root.replaceChildren();
        const ui=createConversationView(root,'subagent');
        const header=document.createElement('div');
        header.className='ai-agent-view-head';
        // 进度重绘只替换左侧信息，保留摘要按钮及其键盘焦点。
        const head=document.createElement('div');
        head.className='ai-agent-view-details';
        const stopExtra=createIconButton({icon:'stop',accessibleName:'停止子代理',tip:'停止子代理',appearance:'plain'});
        stopExtra.className='ai-icon-btn';
        stopExtra.hidden=true;
        header.append(head,stopExtra);
        root.prepend(header);
        const input=composerInputHost(ui.input);
        const view:any={...spec,root,ui,input,head,stopExtra,...mountConversationTab(ui.body),
            name:spec?.name || '子代理',key:spec?.subId || spec?.toolCallId,
            advisor:!!spec?.sessionId && !spec.subId && spec.toolCallId===advisorViewKey(spec.sessionId)};
        const {transcript} = ctx.conversation;
        bindConversationMessages(ui.body,view.lifecycle.signal,{
            openTargets:transcript.openTargets,
            handleMessageClick:event=>{
                if(view.projection && (event.target as Element).closest('.ai-md a[href],.ai-msg-action[data-ai-act="copy"]'))
                    transcript.click?.(event,view.projection);
            },
            showAIMessageContextMenu:event=>{
                if(view.projection) transcript.context?.(event,{body:ui.body,sessionId:view.key,projection:view.projection});
            },
        });
        if(view.advisor) {
            ui.root.remove();
            ui.statsWrap.remove();
            stopExtra.remove();
            agentViews.add(view);
            view.lifecycle.switchSession(view.key,{refresh:()=>renderAgentView(view)});
            return view;
        }
        view.history=mountAgentHistory(view,ctx.backend,()=>renderAgentView(view));
        const currentSession=()=>{const {live,record}=targetOf(view);return (live||record)?.session || null;};
        const sync=()=>{if(agentViews.has(view)) updateInput(view);};
        const conversation=ctx.conversation;
        const stop=()=>{
            const {live}=targetOf(view);
            if(live && agentViews.has(view)) stopSubAgentDeep(live,'用户停止子代理');
            renderAgentView(view);
        };
        const editor=conversation.build({
            el:{input,send:ui.send} as any,
            currentSession,ui:{updateSendState:sync,updateContextCount:sync,updateSlash:sync} as any,
            notifyComposerExpandPage:undefined,submitInstruction:()=>submit(view),
            stopGeneration:stop,slashState:{open:false,index:0,items:[]},suggestion:undefined,textOnly:true,getScopeRoot:()=>'',sessionLinks:undefined,
        });
        view.usage=mountComposerUsage(ui.refs,view.lifecycle.signal,()=>currentSession() || agentStatusMeta(view),{
            totals:session=>{
                const totals=sessionUsageTotals(session);
                const meta=agentStatusMeta(view);
                return {...totals,rounds:meta?.rounds || totals.rounds,total:meta?.tokens || totals.total};
            },
        });
        view.editor=editor;
        agentViews.add(view);
        view.summary=ctx.conversation.mountActivity?.(root,ui.todos as HTMLDivElement,view.scroll.update);
        view.publishDraft=drafts.bindText(view.key,input,()=>editor.resizeInput(),view.lifecycle.signal);
        input.setAttribute('aria-label','给子代理补充指示');
        view.bindings=editor.connectView({
            active:()=>agentViews.has(view) && targetOf(view).canType,
            sessionId:()=>view.subId,runningBackgroundCountOf:()=>0,
        });
        view.bindings.mount();
        stopExtra.addEventListener('click',stop,{signal:view.lifecycle.signal});
        editor.resizeInput();
        view.lifecycle.mount(view.summary,view.bindings,view.history);
        view.lifecycle.switchSession(view.key,{refresh:()=>renderAgentView(view),leave:view.publishDraft});
        return view;
    }

    function unmountAgentView(root:HTMLElement) {
        for(const view of agentViews){
            if(view.root!==root) continue;
            agentViews.delete(view);
            view.lifecycle.dispose();
            if (view.advisor) agentRecordHydrateTried.delete(view.key);
            root.replaceChildren();
            return true;
        }
        return false;
    }

    function openAgentView(spec: any) {
        const target: Record<string, any> = {
            toolCallId: String((spec && spec.toolCallId) || ''),
            subId: String((spec && spec.subId) || ''),
            name: String((spec && spec.name) || '子代理'),
            sessionId: String((spec && spec.sessionId) || ''),
        };
        if (!target.toolCallId && !target.subId) return;
        if (!target.subId && target.toolCallId === advisorViewKey(target.sessionId)) target.parentSessionId = target.sessionId;
        // 父级信息（标签页 tooltip / 详情头部面包屑共用）：调用方（HUD chips / 团队视图）不必各自算
        const {live,record,mismatch}=targetOf(target);
        if(mismatch) return;
        const parent = agentParentInfo(target);
        target.parentLabel = parent.label;
        target.depth = parent.depth;
        // 透传 parentSessionId：记录被 LRU 回收后 agentParentInfo 仍能靠它回落到父会话标题
        const source=live || record || storedAgent(target);
        target.parentSessionId = String(source?.parentSessionId || target.parentSessionId || '');
        // 磁盘转录的分桶 id：落盘时用的是根会话（嵌套代理的 parentSessionId 是上层子代理
        // 的会话 id，对不上桶）。记录里有 rootSessionId，运行态有 artifactDir，都没有再回落。
        target.agentArtifactDir = String((source && (source.artifactDir || source.rootSessionId)) || '');
        target.task=String(source?.task || '');
        if (!isFloatWindow?.() && typeof openAgentTab === 'function') {
            if (openAgentTab(target)) return;
        }
        if (!el.agentView) return;
        el.agentView.classList.remove('hidden');
        overlayView = mountAgentView(el.agentView, {...target, overlay: true});
    }

    function closeAgentView() {
        if (overlayView) unmountAgentView(overlayView.root);
        overlayView = null;
        if (el.agentView) {
            el.agentView.classList.add('hidden');
            el.agentView.textContent = '';
        }
    }

    return {
        agentViews,
        scheduleAgentViewRender, refreshAgentViewIfOpen,
        renderAgentView, openAgentView, closeAgentView,
        mountAgentView, unmountAgentView,
    };
}
