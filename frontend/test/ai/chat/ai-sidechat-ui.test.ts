import test from 'node:test';
import {inBrowser} from '../../_helpers/ui-browser.ts';
import {readFileSync} from 'node:fs';

test('真实支线标签：定位摘录 / 中文输入 / 双击发送 / 保留草稿 / 切换主面板 / 停止 / 转正', t =>
    inBrowser(t, ['./src/bridge/views/bridge-sidechat-view.ts'], async (api, check) => {
        const drafts = new Map([['s','来自来源的引用']]);
        let active = false, askOnly = true, busy = false, fail = false, stops = 0, calls = 0;
        const mount = () => {
            const doc = {name:'测试支线',sideChat:'s',sideChatMeta:{ownerTitle:'母会话'}} as Record<string, any>;
            const view = api.createBridgeSideChat({docs:[], activateDoc:()=>{},addDocToFocusedGroup:()=>{},closeDocNow:()=>{},
                els:{tabsHost:document.body}, aiPanel:{
                    bridgeSideChatState:()=>({ok:true,inPlace:active,ownerTitle:'母会话',askOnly,sourceCount:1,streaming:busy}),
                    bridgeSideChatDraft:(id: string)=>drafts.get(id),
                    bridgeSaveSideChatDraft:(id: string,v: string)=>drafts.set(id,v),
                    bridgeRenderSideChat:(body: HTMLElement)=>{body.innerHTML='<div class="ai-msg sidechat-source-message">源文</div>';return true;},
                    bridgeSideChatSend:async()=>{calls++;await new Promise(r=>setTimeout(r,15));return {ok:!fail};},
                    bridgeSideChatStop:()=>{stops++;busy=false;},
                    bridgeSideChatPromote:()=>{askOnly=false;active=true;},
                }});
            view.createSideChatView(doc);
            return doc;
        };
        let doc = mount();
        let root: HTMLElement = doc.sideChatRoot;
        const input = () => root.querySelector('textarea')!;
        check(input().value==='来自来源的引用' && !input().disabled,'标签读来源预填；切走母会话不妨碍旁问');
        const excerpt = root.querySelector('.sidechat-source-message') as HTMLElement;
        const toggle = root.querySelector('.sidechat-toolbar button') as HTMLButtonElement;
        check(getComputedStyle(excerpt).display==='none','来源折叠');
        toggle.click();check(getComputedStyle(excerpt).display!=='none' && toggle.getAttribute('aria-expanded')==='true','源可查看');
        check(!root.querySelector('.sidechat-chip'),'无全局胶囊');
        input().dispatchEvent(new KeyboardEvent('keydown',{key:'Enter',isComposing:true,cancelable:true}));check(!calls,'输入法不误发');
        const enter=()=>input().dispatchEvent(new KeyboardEvent('keydown',{key:'Enter',cancelable:true}));
        fail=true;enter();enter();await new Promise(r=>setTimeout(r,30));check(calls===1 && !!input().value,'双 Enter 合并，失败留稿');
        fail=false;enter();input().value='下一条草稿';input().dispatchEvent(new Event('input'));
        await new Promise(r=>setTimeout(r,30));check(input().value==='下一条草稿','迟到成功不覆盖新输入');
        doc.tabUnmount();doc.pane.remove();busy=true;doc=mount();root=doc.sideChatRoot;
        check(input().value==='下一条草稿','关闭重开恢复原稿');
        (root.querySelector('.sidechat-stop') as HTMLButtonElement).click();check(stops===1,'停止只指向此支线');
        (root.querySelector('.sidechat-toolbar button:nth-child(2)') as HTMLButtonElement).click();
        check(!askOnly,'显式转为独立会话');
        doc.tabUnmount();
    }, readFileSync(new URL('../../../src/styles/settings.css',import.meta.url),'utf8'),'',{strict:true}));
