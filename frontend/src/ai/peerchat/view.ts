import {el} from '../../core/dom.ts';
import {peerExample} from '../../types/peerchat/protocol.ts';
import {createButton, createInput, createTextarea, openModal} from '../../core/ui/public.ts';
import {audience, memberLabel, projection, wantsSend, type API, type Audience, type Message, type Room, type Send, type Snapshot} from './client.ts';
import {timeline} from './timeline.ts';
import './peerchat.css';

function field(label: string, value: string, limit: number) {
    return createInput({value,tabFillPlaceholder:false,attrs:{'aria-label':label,maxlength:limit}});
}

// 入口本身不读写任何群数据。只有主动进入试用才会打开独立的本地数据库。
export function installPeerChat(api: API) {
    const actions = document.getElementById('ai-group-actions');
    if (!actions || actions.querySelector('[data-peer-launch]')) return;
    const launch = createButton({label:'平等群聊 · 试用',size:'sm',onClick:()=>openPreview(api,launch)});
    launch.dataset.peerLaunch = '1';
    actions.append(launch);
}

function openPreview(api: API, launch: HTMLButtonElement) {
    const root = el('section','peer-view');
    const info = el('div','peer-note','仅本地模拟 · 不连接真实模型，不读取旧会话。试用消息保存在此设备，请勿输入敏感信息。');
    const status = el('div','peer-note');
    status.setAttribute('role','status');
    const content = el('div','peer-content');
    root.append(info,content,status);
    let closed = false;
    let room: Room|null = null;
    let rooms: Room[] = [];
    let epoch = 0;
    const fail = (e: unknown) => {
        if (!closed) status.textContent = '未完成：'+(e instanceof Error ? e.message : String(e));
    };
    const show = (text: string) => {status.textContent=text;};
    const watch = projection(api,render,fail);
    const focus = () => { if (!document.hidden) void watch.refresh(); };
    const changed = (id: unknown) => watch.notify(Array.isArray(id) ? id[0] : id);
    const off = window.runtime?.EventsOn?.('peerchat:changed',changed);
    const devChanged = (e: Event) => changed((e as CustomEvent<unknown>).detail);
    if (!window.runtime?.EventsOn) window.addEventListener('peerchat:preview',devChanged);
    window.addEventListener('focus',focus);
    document.addEventListener('visibilitychange',focus);
    openModal({
        id:'peerchat-preview', mask:'auto', cardClass:['peer-dialog'],
        onClose:()=>{
            closed=true;
            watch.dispose();
            if (typeof off==='function') off();
            window.removeEventListener('peerchat:preview',devChanged);
            window.removeEventListener('focus',focus);
            document.removeEventListener('visibilitychange',focus);
            queueMicrotask(()=>launch.focus());
        },
    },{title:'平等群聊 · 本地试用',body:root});

    const log = el('div','peer-history');
    const meter = el('div','peer-note');
    const header = el('div','peer-line');
    const recipients = el('div','peer-line');
    const quoted = el('div','peer-line');
    const sendInfo = el('small','peer-note');
    const composer = createTextarea({rows:2,placeholder:'说点什么，输入 @ 选人，Shift + Enter 换行',tabFillPlaceholder:false,attrs:{'aria-label':'群消息',maxlength:2000}});
    const submit = createButton({label:'发送',variant:'primary',onClick:()=>void send()});
    let selection = new Set<string>();
    let mode: Audience = 'auto';
    let reference: Message|undefined;
    let last: Send|undefined;
    let forwarding = false;
    let observing = '';
    const rows = timeline(log,m=>{
        reference=m;
        renderQuote();
        composer.control.focus();
    },async m=>{
        const target = room;
        if (!target) return;
        try {await api.PeerStop(target.id,m.id);await watch.refresh();}
        catch(e){fail(e);}
    });

    function renderQuote() {
        quoted.replaceChildren();
        if (room && reference) {
            quoted.append(el('span','peer-note','引用 '+memberLabel(room,reference.memberId)+'：'+reference.text.slice(0,44)),
                createButton({label:'取消引用',size:'sm',onClick:()=>{reference=undefined;renderQuote();composer.control.focus();}}));
        }
    }
    function renderMembers() {
        if (!room) return;
        const target=room;
        const pressed = (label:string,yes:boolean,action:()=>void) => {
            const b=createButton({label,size:'sm',variant:yes?'primary':'default',onClick:()=>{
                action();
                renderMembers();
                composer.control.focus();
            }});
            b.setAttribute('aria-pressed',String(yes));
            return b;
        };
        const choose = (m: Audience) => {mode=m;selection.clear();};
        recipients.replaceChildren(pressed('自然接话',mode==='auto',()=>choose('auto')));
        for (const member of target.members) {
            const b=pressed('@'+memberLabel(target,member.id),selection.has(member.id),()=>{
                if (selection.has(member.id)) selection.delete(member.id); else selection.add(member.id);
                mode=selection.size?'selected':'auto';
                composer.control.value=composer.control.value.replace(/(^|\s)@$/,'$1');
            });
            b.dataset.member=member.id;
            b.addEventListener('keydown',e=>{
                const chips=[...recipients.querySelectorAll<HTMLButtonElement>('[data-member]')];
                if (e.key==='ArrowRight'||e.key==='ArrowLeft'){
                    e.preventDefault();
                    chips[(chips.indexOf(b)+(e.key==='ArrowRight'?1:chips.length-1))%chips.length].focus();
                }
            });
            recipients.append(b);
        }
        recipients.append(pressed('都回答',mode==='all',()=>choose('all')),pressed('仅分享',mode==='share',()=>choose('share')));
        const n=mode==='share'?0:mode==='all'?target.members.length:selection.size||1;
        sendInfo.textContent=n+' 次模拟调用 · 每人最多预占 3,000 · 只有点选的 @ 标签生效';
    }

    function render(state: Snapshot) {
        if (room?.id!==state.room.id || closed) return;
        const {usage:u}=state;
        meter.textContent='今日 '+u.calls+' 次 · 模拟输入 '+u.input.toLocaleString()+' / 输出 '+u.output.toLocaleString()
            +' · 预占 '+u.held.toLocaleString()+' · 余量 '+(u.limit-u.held-u.input-u.output).toLocaleString()+' / '+u.limit.toLocaleString();
        rows.render(state);
        if (observing) {
            const replies = state.messages.filter(m=>m.memberId && m.replyTo===observing);
            if (replies.length && replies.every(m=>m.status!=='streaming' && m.status!=='queued')) {
                const completed=replies.filter(m=>m.status==='done').length;
                show('本条已结束，收到 '+completed+' / '+replies.length+' 份回复。');
                observing='';
            }
        }
    }
    async function send() {
        const text=composer.control.value.trim();
        if (!room || !text || forwarding) return;
        const target=room;
        const command: Send={room:room.id,text,...audience(mode,[...selection]),replyTo:reference?.id??'',clientId:''};
        const same=last&&JSON.stringify({...last,clientId:''})===JSON.stringify(command);
        command.clientId=same&&last?last.clientId:crypto.randomUUID();
        last=command;
        submit.disabled=true;
        forwarding=true;
        composer.control.readOnly=true;
        recipients.inert=true;
        quoted.inert=true;
        header.inert=true;
        log.inert=true;
        try {
            const receipt=await api.PeerSend(command);
            if (closed || room!==target) return;
            last=undefined;
            composer.control.value='';
            reference=undefined;
            selection.clear();
            mode='auto';
            renderQuote();
            renderMembers();
            observing=receipt.targets.length ? receipt.id : '';
            show(receipt.targets.length?'已发送，等待 '+receipt.targets.length+' 位群友回应。':'已分享，没有调用模型。');
            void watch.refresh();
        } catch(e) {fail(e);}
        finally {
            forwarding=false;
            submit.disabled=false;
            composer.control.readOnly=false;
            recipients.inert=quoted.inert=header.inert=log.inert=false;
            if (!closed && room===target) composer.control.focus();
        }
    }
    composer.control.addEventListener('keydown',e=>{
        if (wantsSend(e)) {e.preventDefault();void send();}
    });
    composer.control.addEventListener('input',e=>{
        if (!(e as InputEvent).isComposing && /(^|\s)@$/.test(composer.control.value)) {
            recipients.querySelector<HTMLButtonElement>('[data-member]')?.focus();
        }
    });
    function enter(target: Room) {
        room=target;
        observing='';
        last=undefined;
        mode='auto';selection=new Set();reference=undefined;
        composer.control.value='';
        rows.reset();show('');meter.textContent='';
        header.replaceChildren(createButton({label:'房间列表',size:'sm',onClick:()=>void list()}),el('strong','',target.title),
            createButton({label:'填入示例题',size:'sm',onClick:()=>{
                if (composer.control.value.trim()) {show('输入框已有内容，请先发送或清空。');return;}
                composer.control.value=peerExample;
                selection.clear();
                mode='all';
                reference=undefined;
                renderQuote();
                renderMembers();
                show('示例题使用预设回复。你可以修改收件人，再点发送。');
                composer.control.focus();
            }}),
            createButton({label:'同步',size:'sm',onClick:()=>void watch.refresh()}));
        renderQuote();renderMembers();
        const footer=el('div','peer-line');
        footer.append(sendInfo,submit);
        content.replaceChildren(header,meter,log,quoted,recipients,composer.element,footer);
        composer.control.focus();
        void watch.open(target.id);
    }

    async function list() {
        room=null;
        void watch.open('');
        const id=++epoch;
        show('');
        const latest=el('div','peer-list');
        const groupName=field('群名','我的试用群',60);
        const names=field('成员昵称','青禾、云杉、白露、松墨',220);
        const create=createButton({label:'创建试用群',variant:'primary',onClick:async()=>{
            create.disabled=true;
            try {
                const created=await api.PeerRoomCreate(groupName.control.value,names.control.value.split(/[、,，]/).map(s=>s.trim()));
                if(!closed&&epoch===id)enter(created);
            } catch(e){fail(e);}
            finally{create.disabled=false;}
        }});
        content.replaceChildren(el('strong','','新建本地群'),el('span','peer-note','群名'),groupName.element,
            el('span','peer-note','成员昵称 · 用顿号分开，2 至 8 位，无需主持人'),names.element,create,latest);
        groupName.control.focus();
        try {
            rooms=await api.PeerRooms();
            if (closed||epoch!==id) return;
            if (rooms.length) latest.append(el('strong','','继续聊天'));
            for (const old of rooms) latest.append(createButton({label:old.title+' · '+old.members.length+' 人',onClick:()=>enter(old)}));
        } catch(e){fail(e);}
    }
    void list();
}
