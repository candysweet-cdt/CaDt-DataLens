// Only synthetic data. No live MCP, desktop input, user profile or model.
import {buildDesktopApproval} from '../../src/ai/desktop/app-approval.ts';
import {createAIActionApprovalCard} from '../../src/ai/security/ai-action-approval-card.ts';
import {createSettingsPaneExternalTools} from '../../src/settings/panes/settings-pane-external-tools.ts';

window.checkDesktopApps = async function () {
    const expect=(v,msg)=>{if(!v) throw new Error(msg);};
    const takeover=document.createElement('div');
    document.body.append(takeover);
    const session={id:'fixture'};
    const canvas=document.createElement('canvas');
    canvas.width=canvas.height=24;
    canvas.getContext('2d').fillRect(2,2,20,20);
    const review={name:'Notes.exe', id:'C:\\Mock\\Notes.exe', icon:canvas.toDataURL(),token:'a'.repeat(48),canAdd:true};
    const answers=[];
    const card=createAIActionApprovalCard({
        el:{takeover},AI_CHEVRON_SVG:'',decideApproval:(_msg,yes,remember)=>answers.push([yes,remember||'']),
        getApprovalTakeoverKey:()=>'',setApprovalTakeoverKey:()=>{},getApprovalTakeoverCollapsed:()=>false,setApprovalTakeoverCollapsed:()=>{},
    },{updateComposerTakeover:()=>{}});
    let oldButton;
    for(const action of ['once','reject','add','ineligible']) {
        const approval=buildDesktopApproval({...review,canAdd:action!=='ineligible'},'mcp__windows__App',
            {mode:'launch',reason:'查看 <b>测试</b> 记录'},session,'',()=>true);
        const toolMessage={toolCallId:'tool',approval};
        card.renderActionTakeover({session,approval,toolMessage});
        let el=takeover.querySelector('.ai-action-takeover');
        expect(el && el.textContent.includes('Notes.exe') && el.textContent.includes('查看 <b>测试</b> 记录') && !el.querySelector('b'),'name/reason');
        await el.querySelector('img').decode();
        const box=el.querySelector('input[type=checkbox]');
        let buttons=el.querySelectorAll('.ai-approval-actions button');
        expect(!el.textContent.includes('同类操作在本会话'),'app must not use web session copy');
        if (action==='ineligible'){expect(!box,'no persistent grant for ineligible app');break;}
        expect(box && !box.checked && el.textContent.includes('同时加入白名单'),'unchecked');
        if(action!=='once') {
            box.click();
            const oldBox=box;
            card.renderActionTakeover({session,approval,toolMessage});
            el=takeover.querySelector('.ai-action-takeover');
            expect(el.querySelector('[data-ai-action-remember="desktop-app"]')?.checked,'explicit checkbox lost during composer repaint');
            expect(el.textContent.includes('本机白名单') && el.textContent.includes('所有会话'),'missing scope');
            oldBox.click(); // stale control cannot mutate the replacement
            buttons=el.querySelectorAll('.ai-approval-actions button');
        }
        if(oldButton) oldButton.click();
        oldButton=buttons[1];
        buttons[action==='reject'?0:1].click();
    }
    expect(JSON.stringify(answers)===JSON.stringify([[true,''],[false,''],[true,'desktop-app']]),'wrong approval '+JSON.stringify(answers));
    const orphan={kind:'action',actionName:'desktop_application',risk:'high',state:'pending',rememberLabel:'同时加入白名单'};
    card.renderActionTakeover({session,approval:orphan,toolMessage:{toolCallId:'stale',approval:orphan}});
    expect(!takeover.querySelector('input') && takeover.querySelector('.ai-approval-actions button:last-child')?.disabled
        && !takeover.textContent.includes('同类操作在本会话'),'cannot approve a detached historical payload');
    const web={state:'pending',kind:'action',actionName:'browser_act',rememberLabel:'本会话允许操作该站点'};
    card.renderActionTakeover({session,approval:web,toolMessage:{toolCallId:'ordinary',approval:web}});
    const ordinary=takeover.querySelector('[data-ai-action-remember="session"]');
    expect(ordinary && !ordinary.checked && !takeover.querySelector('[data-ai-action-remember="desktop-app"]'),'unchanged ordinary card');
    ordinary.click();
    takeover.querySelector('.ai-approval-actions button:last-child').click();
    expect(answers.at(-1)[1]==='session','browser grant stays session-only');
    const list=document.createElement('div');
    list.id='extcap-desktop';
    document.body.append(list);
    const app={revision:4,allow:[review.id],block:[]};
    let saved;
    const notes=[];
    const pane=createSettingsPaneExternalTools({
        flash:(msg)=>notes.push(msg),
        backend:{
            ToolsConfigGetV2:async()=>({}),MCPGetConfig:async()=>({desktopGo:true,mcpServers:{}}),
            MCPDesktopPlan:async()=>({workerTools:[]}),
            MCPDesktopApps:async(action,data)=>{if(action==='save')saved=JSON.parse(data);return app;},
        },
    });
    await pane.renderExternalToolsPane();
    const findButton=(scope,text)=>[...scope.querySelectorAll('button')].find(b=>b.textContent===text);
    findButton(list,'管理应用').click();
    await new Promise(r=>setTimeout(r,40));
    const allow=document.querySelector('[aria-label="桌面应用白名单"]');
    const block=document.querySelector('[aria-label="桌面应用黑名单"]');
    expect(allow?.value===review.id && block?.value==='', 'settings: '+notes.join(' '));
    block.value=review.id;
    findButton(document,'保存名单').click();
    await new Promise(r=>setTimeout(r,30));
    expect(saved?.revision===4 && saved.block[0]===review.id && saved.allow[0]===review.id,'settings save');
    return {answers,checkedIcon:true,checkedNameAndReason:true,settings:true};
};
