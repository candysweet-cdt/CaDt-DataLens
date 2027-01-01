import test from 'node:test';
import {readFileSync} from 'node:fs';
import {inBrowser} from '../_helpers/ui-browser.ts';

const css = ['app', 'settings', 'ai', 'overlay'].map(f =>
    readFileSync(new URL('../../src/styles/' + f + '.css', import.meta.url), 'utf8')).join('\n');

test('会话、群聊和工具卡通过公共组件保留焦点、菜单、流式刷新和工具动作', t => {
    inBrowser(t, ['./test/_helpers/ai-ui-fixture.ts'], async ({verifyAISurfaces}, check) => {
        await verifyAISurfaces(check);
    }, css + '\n* {transition-duration:0s!important}');
});

test('会话筛选时可操作工作区，退出后恢复原折叠和分页，空工作区也可切换', t => {
    inBrowser(t, ['./src/ai/session/ai-session-list.ts'], async ({createAISessionList}, check) => {
        const host = document.createElement('div');
        host.id = 'ai-session-list';
        host.className = 'ai-session-list';
        host.style.height = '240px';
        const input = document.createElement('input');
        const row = document.createElement('div');
        row.append(input);
        document.body.append(row, host);
        const sessions = Array.from({length: 23}, (_, i) => ({
            id: 'a' + i, title: (i < 12 ? '菜单' : '普通') + i, workspace: 'A', updatedAt: 30 - i,
        }));
        sessions.push({id: 'b', title: '菜单样式', workspace: 'B', updatedAt: 1});
        const profiles = ['A', 'B', 'C'].map(id => ({
            id, name: '项目' + id, major: 'main', roots: [{id: 'main', path: id}],
        }));
        const streams = new Map();
        const jobs = new Set<string>();
        let current = sessions[0];
        const list = createAISessionList({
            sessionListEl: host, sessionFilterInput: input, sessionFilterRow: row,
            aiWorkspaceKey: String, aiWorkspaceName: String, sessionWorkspacePath: s => s.workspace,
            windowWorkspacePath: () => 'A', focusedWorkspaceKey: () => 'A',
            workspaceMenu: {workspaceProfiles: () => profiles, createWorkspace() {}},
            ui: {updateHeadHud() {}}, el: {}, getSessions: () => sessions, currentSession: () => current,
            streams, sessionHasLiveBgJob: id => jobs.has(id), reading: id => id===current?.id, stop: {action: () => ''},
        });
        const find = (selector: string) => host.querySelector<HTMLButtonElement>(selector)!;
        const section = () => find('[data-ai-list-focus="section:workspace"]');
        const group = (id: string) => find('[data-drag-id="' + id + '"] .ai-session-header-toggle');
        const all = () => find('[data-ai-list-focus="workspace:expand-all"]');
        const count = () => host.querySelectorAll('[data-ai-list-section="canonical"]').length;
        const search = async (text: string) => {
            input.value = text;
            input.dispatchEvent(new Event('input'));
            await new Promise(resolve => setTimeout(resolve, 170));
        };
        list.renderSessionList();
        check(count() === 10, '普通列表先显示一页');
        find('.ai-session-group-more').click();
        check(count() === 20, '点击更多追加一页');
        const fullHeight = host.scrollHeight;
        await search('菜单');
        check(count() === 13 && !find('.ai-session-group-more'), '跨工作区展开全部命中，不混入未命中项');
        input.value = '';
        list.renderSessionList();
        check(count() === 20 && !!find('.ai-session-group-more'), '空框即使漏发 input，刷新也不能沿用旧筛选');
        await search('菜单');
        input.value = '';
        input.dispatchEvent(new Event('input'));
        check(count() === 20, '清空立即还原，无需等待防抖或关闭漏斗');
        input.dispatchEvent(new CompositionEvent('compositionstart'));
        input.value = 'cai';
        input.dispatchEvent(new Event('input'));
        list.renderSessionList();
        check(count() === 20, '中文输入法未提交的拼音不参与过滤');
        input.value = '菜单';
        input.dispatchEvent(new CompositionEvent('compositionend'));
        check(count() === 13, '输入法提交时读取实际文字');
        input.value = '';
        input.dispatchEvent(new Event('blur'));
        check(count() === 20, '失焦时同步空框');
        await search('菜单');
        section().click();
        check(count() === 0 && section().getAttribute('aria-expanded') === 'false', '筛选时可收起工作区总标题');
        section().click();
        group('A').click();
        list.renderSessionList();
        check(count() === 1 && !!find('[data-ai-session-id="b"]'), '增量刷新保留单组折叠');
        group('A').click();
        check(count() === 13, '再次展开单组');
        all().click();
        check(count() === 0, '筛选时可全部折叠');
        all().click();
        check(count() === 13, '筛选时可全部展开');
        await search('项目B');
        check(count() === 1 && !!find('[data-ai-session-id="b"]'), '按工作区名筛选');
        await search('项目A');
        check(count() === 23, '切换仅工作区名命中的筛选词也更新列表');
        section().click();
        check(count() === 0, '仅工作区名命中时也可折叠');
        input.dispatchEvent(new KeyboardEvent('keydown', {key: 'Escape'}));
        check(count() === 20 && host.scrollHeight === fullHeight, '退出筛选恢复页数和滚动范围');
        check(group('B').getAttribute('aria-expanded') === 'false', '筛选中的展开不改原分组偏好');
        group('C').click();
        check(group('C').getAttribute('aria-expanded') === 'true', '空工作区也能切换展开状态');
        find('.ai-session-group-more').click();
        check(count() === 23 && host.scrollHeight > fullHeight, '退出后仍能继续追加至末页');
        list.toggleSessionFilter(true);
        const pending = search('菜单');
        list.toggleSessionFilter(false);
        await pending;
        check(count() === 23 && !input.value && row.classList.contains('hidden'), '关漏斗取消待执行筛选');
        for (const id of ['side', 'side2']) {
            sessions.push({...sessions[0], id, title: '重新设计 Tab 操作菜单' + id, sideOf: 'a0', sideChatMode: 'work'} as any);
        }
        list.renderSessionList();
        const toggle = find('.ai-side-group [aria-expanded]');
        check(toggle.textContent === '2' && toggle.getAttribute('aria-label') === '展开侧聊（2）' &&
            toggle.querySelectorAll('svg').length === 2 && !find('.ai-side-tree'), '侧聊均空闲时默认收起，分支图标与数量同排');
        const details = toggle.closest<HTMLElement>('.ai-session-details')!;
        const meta = details.querySelector<HTMLElement>('.ai-session-meta')!;
        const parent = toggle.closest<HTMLElement>('.ai-session-item')!;
        const more = parent.querySelector<HTMLButtonElement>('.ai-session-more')!;
        more.focus();
        for (const width of [208, 320]) {
            host.style.width = width + 'px';
            const info = meta.getBoundingClientRect(), entry = toggle.getBoundingClientRect();
            check(info.width > 0 && info.right <= entry.left && Math.abs(info.top + info.height/2 - entry.top - entry.height/2) < 1 &&
                Math.abs(entry.right - details.getBoundingClientRect().right)<1 && entry.right<=more.getBoundingClientRect().left,
                '侧聊按钮靠右且不占用更多菜单的位置');
        }
        toggle.focus();
        toggle.click();
        const tree = find('.ai-side-tree');
        check(tree.children.length===2 && !tree.querySelector('.ai-session-badge'), '展开树保留两条侧聊且不重复身份标记');
        const childMore = tree.querySelector<HTMLButtonElement>('.ai-session-more')!;
        const parentMore = find('.ai-session-item:has(.ai-side-group) .ai-session-more');
        const normalMore = find('[data-ai-session-id="a1"] .ai-session-more');
        check([parentMore, childMore].every(el => Math.abs(el.getBoundingClientRect().right-normalMore.getBoundingClientRect().right)<1),
            '主会话、侧聊和普通会话的更多菜单右对齐');
        check(getComputedStyle(tree.lastElementChild!, '::before').borderLeftWidth==='1px', '树线连接到最后一个子项');
        find('.ai-side-group [aria-expanded]').click();
        const folded = find('.ai-side-group [aria-expanded]');
        check(folded.getAttribute('aria-expanded') === 'false' && !find('.ai-side-tree'), '点击同一入口重新折叠');
        list.toggleSessionFilter(true);
        await search('重新设计 Tab');
        check(find('.ai-side-tree')?.children.length === 2, '筛选时展开匹配的侧聊');
        find('.ai-side-group [aria-expanded]').click();
        check(!find('.ai-side-tree'), '筛选时也可手动折叠');
        find('.ai-side-group [aria-expanded]').click();
        list.toggleSessionFilter(false);
        check(!find('.ai-side-tree'), '筛选中展开不改变原折叠状态');
        const expectExpanded = (expanded: boolean, label: string) => {
            list.renderSessionList();
            check(!!find('.ai-side-tree') === expanded &&
                find('.ai-side-group [aria-expanded]').getAttribute('aria-expanded') === String(expanded), label);
        };
        const side = sessions.at(-2)!;
        const otherSide = sessions.at(-1)!;
        Object.assign(otherSide, {unread: 'done'});
        expectExpanded(true, '聚焦主会话时，完成未读绿点也自动展开');
        check(!!find('.ai-side-tree .ai-session-status.done'), '展开后在侧聊行显示完成提示');
        current = sessions[1];
        expectExpanded(false, '离开主会话后完成未读的侧聊自动收起');
        check(!!find('.ai-side-group .ai-session-status.done'), '后台收起后保留完成提示');
        streams.set('side', {});
        expectExpanded(false, '后台侧聊运行也不自动展开');
        current = sessions[0];
        expectExpanded(true, '返回主会话，一条运行、一条完成未读时自动展开');
        current = sessions[1];
        expectExpanded(false, '离开主会话时收起仍在运行的侧聊');
        current = sessions[0];
        expectExpanded(true, '再次返回运行中的主会话自动展开');
        find('.ai-side-group [aria-expanded]').click();
        expectExpanded(false, '手动收起运行中的侧聊后刷新不会弹开');
        check(!!find('.ai-side-group .ai-session-status.running'), '收起时保留运行标记');
        current = sessions[1];
        expectExpanded(false, '切走清除手动收起记录');
        current = sessions[0];
        expectExpanded(true, '切回后重新按当前状态自动展开');
        streams.clear();
        expectExpanded(true, '运行结束但还有完成未读时保持展开');
        Object.assign(otherSide, {unread: ''});
        expectExpanded(false, '全部空闲且没有未读时自动收起');
        find('.ai-side-group [aria-expanded]').click();
        expectExpanded(true, '已读侧聊仍可手动展开');
        current = sessions[1];
        expectExpanded(false, '离开时手动展开的已读侧聊也收起');
        current = sessions[0];
        expectExpanded(false, '再次聚焦时全部完成且已读不展开');
        jobs.add('side');
        expectExpanded(true, '下一轮有后台任务时重新展开');
        jobs.clear();
        Object.assign(side, {messages: [{approval: {state: 'pending'}}]});
        expectExpanded(true, '等待审批时保持展开');
        Object.assign(side, {messages: [], unread: 'error'});
        expectExpanded(true, '存在未读错误时保持展开');
        Object.assign(side, {unread: 'done'});
        expectExpanded(true, '所有侧聊完成但仍未读时保持展开');
        Object.assign(side, {unread: ''});
        expectExpanded(false, '所有侧聊完成且已读后自动收起');
        Object.assign(side, {_closed: true});
        expectExpanded(true, '有待继续的侧聊草稿时展开');
        Object.assign(side, {_closed: false});
        expectExpanded(false, '草稿清除后自动收起');
        current = sessions[1];
        list.renderSessionList();
        list.toggleSessionFilter(true);
        await search('重新设计 Tab');
        check(find('.ai-side-tree')?.children.length === 2, '后台主会话的侧聊仍可通过搜索展开');
        list.toggleSessionFilter(false);
        expectExpanded(false, '退出搜索后后台侧聊恢复收起');
        current = sessions[0];
        Object.assign(sessions.at(-1)!, {archivedAt: 1});
        list.renderSessionList();
        check(find('.ai-side-group [aria-expanded]').textContent === '1', '单独归档的侧聊离开活动树');
        find('[data-ai-list-focus="archive"]').click();
        check(!!find('[data-ai-session-id="side2"]'), '单独归档的侧聊在归档区可见');
        Object.assign(sessions[0], {archivedAt: 2});
        Object.assign(sessions.at(-2)!, {archivedAt: 2});
        list.renderSessionList();
        find('.ai-side-group [aria-expanded]').click();
        check(find('.ai-side-tree')?.children.length === 2 &&
            host.querySelectorAll('[data-ai-session-id="side2"]').length === 1, '整组归档后两条侧聊合并展示且不重复');
    }, css);
});

test('同时打开三个侧聊，关闭中间的空侧聊立即更新侧栏且保留其余标签', t => {
    inBrowser(t, ['./src/editor/editor-groups.ts','./src/ai/chat/ai-message-hosts.ts',
        './src/ai/chat/ai-sidechat.ts','./src/ai/session/ai-session-lifecycle.ts',
        './src/ai/session/ai-session-list.ts'], async (api,check) => {
        const noop=()=>{};
        const parent={id:'p',title:'主会话',workspace:'A',updatedAt:1,messages:[{role:'user',content:'原问题'}]};
        const rows:any[]=[parent], docs:any[]=[], removed:string[]=[];
        const streams=new Map(), texts=new Map(), drafts=new Map();
        const host=document.createElement('div');
        document.body.append(host);
        const byId=(id:string)=>rows.find(s=>s.id===id) || drafts.get(id);
        const list=api.createAISessionList({
            sessionListEl:host,ui:{updateHeadHud:noop},el:{},streams,sessionHasLiveBgJob:()=>false,
            reading:()=>false,stop:{action:()=>''},getSessions:()=>rows,currentSession:()=>parent,sessionById:byId,
            aiWorkspaceKey:String,aiWorkspaceName:String,sessionWorkspacePath:(s:any)=>s.workspace,
            windowWorkspacePath:()=> 'A',focusedWorkspaceKey:()=> 'A',
        });
        const hosts=api.createAIMessageHosts({panel:{root:host,messages:()=>null},visible:()=>true,current:()=>parent});
        const lifecycle=api.createAISessionLifecycle({
            sessions:{byId,list:()=>rows,activeId:()=>parent.id},busy:{isBusy:(id:string)=>streams.has(id),compactPreparing:noop,turnStarting:noop},
            registry:{removeById:(id:string)=>rows.splice(rows.findIndex(s=>s.id===id),1)},
            cleanup:{approvalRules:noop,modelNotes:noop,composerDraft:(id:string)=>{side.detach(id);texts.delete(id);},
                prompt:noop,subAgents:noop,desktop:noop,queue:noop,mailbox:noop,subAgentRecords:noop,hiddenBrowser:noop},
            store:{useDisk:()=>true,remove:async(id:string)=>{removed.push(id);}},log:noop,
            persist:{sessions:noop},ui:{renderList:list.renderSessionList},
        });
        const side=api.createAISidechat({
            drafts,getSessions:()=>rows,currentSession:()=>parent,sessionById:byId,
            createSessionData:(title:string)=>({id:String(docs.length+1),title}),setDraft:(id:string,text:string)=>texts.set(id,text),
            renderSessionList:list.renderSessionList,persistSessions:noop,discardEmpty:lifecycle.discardEmptySide,
            openSideChatTab:({sessionId:id,ownerId}:any)=>{
                const tab={body:document.createElement('div')};
                document.body.append(tab.body);
                hosts.registerSideChatHost(id,tab);
                docs.push({id,sideChat:id,sideChatMeta:{ownerId},mode:'sidechat',format:{id:'sidechat'},
                    tabUnmount:()=>{hosts.unregisterSideChatHost(id,tab);tab.body.remove();}});
                return true;
            },
        });
        const editor=api.createEditorGroups({docs,els:{tabsHost:document.createElement('div')},settings:{},backend:{},
            cancelAutoSave:noop,activityLog:{log:noop},scheduleSessionSave:noop,syncRunButtonState:noop,updateBackendDirty:noop,
            aiPanel:{bridgeSideDraftClosed:(id:string)=>{if(!hosts.hasHost(id)) side.closeDraft(id,texts.get(id));}}});
        const a=side.openSideChat(), b=side.openSideChat(), c=side.openSideChat();
        a.messages.push({role:'user',content:'继续执行'});
        streams.set(a.id,{});
        side.saveDraft(a.id,'',[],true);
        side.saveDraft(b.id,'先输入');
        side.saveDraft(b.id,'');
        side.saveDraft(c.id,'保留草稿');
        const ids=()=>Array.from(host.querySelectorAll<HTMLElement>('.ai-side-tree [data-ai-session-id]'),n=>n.dataset.aiSessionId).sort().join();
        const count=()=>host.querySelector('.ai-side-group [aria-expanded]')?.textContent;
        check(ids()===[a.id,b.id,c.id].sort().join() && count()==='3','关闭前显示三个侧聊');
        const [first,middle,last]=docs;
        editor.closeDocNow(middle);
        check(ids()===[a.id,c.id].sort().join() && count()==='2','无需手动重绘，侧栏数量和条目立即同步');
        check(removed.length===1 && removed[0]===b.id && !byId(b.id),'只删除指定侧聊的记录');
        check(docs.length===2 && docs[0]===first && docs[1]===last && hosts.hasHost(a.id) && hosts.hasHost(c.id),'其他标签仍在');
        check(streams.has(a.id) && byId(a.id)===a && byId(c.id)===c && texts.get(c.id)==='保留草稿','运行状态和草稿均保留');
    },css);
});
