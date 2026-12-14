// Structured action plans are inert data, never scripts. Check the entire shape
// first. Before every mutation re-check target, policy, lifecycle and approval.
import type {BrowserBundleDeps} from './bundles/browser-bundle.ts';
import {buildActionApprovalSpec} from '../../core/action-approval-spec.ts';
import {batchTargetValid,createBrowserSnapshots,nativeBrowserOperation,pinnedPage,waitOnPage} from './browser-runtime.ts';

type Step={id:string;action:'type'|'select'|'click'|'hover'|'scroll'|'wait';selector?:string;ref?:string;
    text?:string;value?:string;byPx?:number;timeoutMs?:number;state?:string;verify?:string};
function validObject(obj:any, keys:string[]) {
    return obj && typeof obj==='object' && !Array.isArray(obj) && Object.keys(obj).every(k=>keys.includes(k));
}
const target=(s:unknown):s is string=>typeof s==='string' && /^#[A-Za-z_][\w-]{0,80}$/.test(s);
const safeText=(s:unknown):s is string=>typeof s==='string' && s.length<=120 && !/[\x00-\x1f\u202a-\u202e\u2066-\u2069]|(?:token|password|secret|bearer|auth|credential|otp|api.key|验证码|密码|密钥)|(?:\d[ -]?){7,}|[\w-]{22,}|@/i.test(s);

export function validateBrowserBatch(input:any):Step[] {
    if (!validObject(input,['steps','after']) || !Array.isArray(input.steps) || !input.steps.length || input.steps.length>8 ||
        !['snapshot','none','changes',undefined].includes(input.after)) throw new Error('批量限 1–8 步，不接受其他工具、网址、脚本或标签 ID');
    const ids=new Set();
    return input.steps.map((s:any,i:number)=>{
        const fail=()=>{throw new Error('第 '+(i+1)+' 步参数无效或需要单步审批，整批未发送');};
        if(typeof s?.id!=='string'||!/^[a-zA-Z0-9_-]{1,32}$/.test(s.id)||ids.has(s.id)) fail();
        ids.add(s.id);
        const keys=['id','action'];
        if(s.action==='wait') {
            if(!validObject(s,[...keys,'selector','state','timeoutMs']) || !target(s.selector) ||
                ![undefined,'present','hidden','visible','enabled'].includes(s.state) ||
                (s.timeoutMs!==undefined && (!Number.isInteger(s.timeoutMs)||s.timeoutMs<200||s.timeoutMs>10000))) fail();
        } else if(s.action==='scroll') {
            if(!validObject(s,[...keys,'byPx']) || !Number.isInteger(s.byPx) || !s.byPx || Math.abs(s.byPx)>3000) fail();
        } else {
            if(!['type','click','hover','select'].includes(s.action)) fail();
            if((s.selector===undefined)===(s.ref===undefined) ||
                (s.selector!==undefined && !target(s.selector)) ||
                (s.ref!==undefined && !(typeof s.ref==='string' && /^[\w-]{8,64}\.\d+:\d+$/.test(s.ref)))) fail();
            if (s.verify!==undefined && !target(s.verify)) fail();
            if(s.action==='type' && !safeText(s.text)) fail();
            if(s.action==='select' && !safeText(s.value)) fail();
            if(!validObject(s,[...keys,'selector','ref','verify',...(s.action==='type'?['text']:s.action==='select'?['value']:[])])) fail();
        }
        return Object.freeze({...s});
    });
}

export function createBrowserBatch(deps:BrowserBundleDeps,snapshot:ReturnType<typeof createBrowserSnapshots>) {
    // A second call with the same id must not silently repeat any action,
    // including when the first result was lost after dispatch.
    const seen=new WeakMap<object,string[]>();
    return async function run(input:any,parent:any) {
        const steps=validateBrowserBatch(input);
        const after=input.after??'snapshot';
        const revoked=batchTargetValid(deps,parent);
        const ctx={...parent,browserRevoked:revoked};
        const session=ctx.session;
        const call=String(ctx.toolMessage?.toolCallId||'');
        const prior=seen.get(session)||[];
        if (!call || prior.includes(call)) throw new Error('批次 ID 缺失或重复，未重放。请先读取当前页面');
        seen.set(session,[call,...prior.slice(0,127)]);
        const tab={id:session.browserTabId};
        const page=await pinnedPage(deps,ctx,tab);
        const initial=new URL(page.url);
        if(!/^https?:$/.test(initial.protocol) || initial.username || initial.password || revoked())
            throw new Error('此页面不支持批量操作，请使用单步工具');
        let end=Date.now()+30000;
        const remaining=()=>Math.min(4500,end-Date.now());
        const approvalTime=async<T>(work:()=>Promise<T>)=>{
            const started=Date.now();
            try {return await work();} finally {end+=Date.now()-started;}
        };
        const fresh=async()=>{
            if(revoked() || remaining()<=0) return false;
            const now=await pinnedPage(deps,ctx,tab);
            return !revoked() && now.pageEpoch===page.pageEpoch && now.url===page.url && remaining()>0;
        };
        const receipt=steps.map(({id,action})=>({id,action,status:'skipped',reason:''}));
        let previous='';
        if(after==='changes') previous=JSON.parse(await snapshot(ctx,page,{},remaining())).snapshot;
        let grant=session.browserBackgroundGrant===true;
        let complete=true;
        for(let i=0;i<steps.length;i++) {
            const s=steps[i], row=receipt[i], tool='browser_'+s.action;
            row.status='not_sent';
            let hook=false;
            try {
                if(revoked() || remaining()<=0 || (grant && session.browserBackgroundGrant!==true)) throw new Error();
                await ctx.browserHook('pre-tool-use',tool);
                hook=true;
                if(revoked() || remaining()<=0) throw new Error();
                const rule=await approvalTime(()=>deps.gate.webRule(page.url,ctx,tool));
                if(rule || !(await fresh())) {row.reason='rule_or_target_changed';break;}
                if(s.action==='wait') {
                    if(!await waitOnPage(deps,ctx,page,s,Math.min(s.timeoutMs??5000,end-Date.now()))) {row.reason='condition_not_met';break;}
                    row.status='verified';
                } else {
                    const check=await nativeBrowserOperation(deps,ctx,page,'check',s,remaining());
                    if(check.status!=='done'||check.value?.ok!==true) {row.reason='target_not_safe_unique_or_visible';break;}
                    const denied=await approvalTime(()=>deps.gate.act(ctx,tool,s,tab));
                    if(denied || !(await fresh())) {row.reason='permission_or_target_changed';break;}
                    // Even a prior session-wide grant does not attest that a page
                    // button is safe. Require a fresh decision on each form action.
                    if(s.action!=='scroll') {
                        const spec=buildActionApprovalSpec('browser_act',{origin:initial.origin,toolName:tool,
                            summary:'步骤 '+(i+1)+'/'+steps.length+' · '+(s.selector||s.ref)+' · '+String(check.value.label||'').slice(0,72)+
                                (s.text!==undefined?' · 输入 '+s.text.length+' 字':s.value!==undefined?' · 选项 '+s.value.length+' 字':'')});
                        const once={...spec,remember:undefined,rememberLabel:undefined,rememberPayload:undefined,source:'仅授权这一步。登录、付款、发送或其他敏感操作请拒绝并改由本人完成。'};
                        const a:any=await approvalTime(()=>deps.approval.request(session,ctx.toolMessage,once));
                        if(!a?.approved||a.cancelled||a.error) {row.reason='approval_denied';break;}
                    }
                    if(!(await fresh()) || (grant && session.browserBackgroundGrant!==true)) throw new Error();
                    grant=session.browserBackgroundGrant===true;
                    if (s.verify) {
                        // Distinguish a negative observation from a failed probe;
                        // loss of evidence must never authorize a write.
                        const before=await nativeBrowserOperation(deps,ctx,page,'probe',{selector:s.verify,state:'visible'},remaining());
                        if(before.status!=='done' || !before.value?.ok || before.value.matched!==false) {
                            row.reason='verification_unavailable_or_already_true';break;
                        }
                    }
                    if(revoked() || remaining()<=0) throw new Error();
                    row.status='result_unknown';
                    const res=await nativeBrowserOperation(deps,ctx,page,'apply',{...s,hallmark:check.value.hallmark},remaining());
                    if(res.status==='not_sent' || (res.status==='done' && res.value?.ok===false)) {
                        row.status='not_sent';row.reason='changed_before_dispatch';break;
                    }
                    if(res.status!=='done' || res.value?.ok!==true) {row.reason='check_page_before_retry';break;}
                    row.status='sent_unverified';
                    if(s.verify) {
                        if(!await waitOnPage(deps,ctx,page,{selector:s.verify,state:'visible'},Math.min(3000,end-Date.now()))) {
                            row.reason='verification_failed';break;
                        }
                        row.status='verified';
                    } else if(res.value.verified===true) row.status='verified';
                    else if(s.action==='type'||s.action==='select') {row.reason='value_not_retained';break;}
                }
            } catch {
                row.reason=row.status==='result_unknown'?'check_page_before_retry':'cancelled_or_target_changed';
                break;
            } finally {
                if(hook) {
                    try {await ctx.browserHook(row.reason?'post-tool-use-failure':'post-tool-use',tool);}
                    catch {row.reason ||= 'hook_failed';}
                }
                if(row.reason) complete=false;
            }
            if(!complete) break;
        }
        complete=complete && receipt.every(r=>!['not_sent','skipped','result_unknown'].includes(r.status));
        let observation:any;
        if(complete && after!=='none') {
            try {
                if(!await fresh()) throw new Error();
                observation=JSON.parse(await snapshot(ctx,page,previous?{mode:'changes',since:previous}:{},remaining()));
            } catch {observation={unavailable:true};}
        }
        if(!complete && ctx.toolMessage) ctx.toolMessage.activityStatus='error';
        return JSON.stringify({complete,steps:receipt,observation,
            note:complete?'sent_unverified means dispatch only, not a verified effect':'Stopped; inspect page first. Never replay completed or uncertain steps.'});
    };
}
