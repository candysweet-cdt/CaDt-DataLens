import {el} from '../../core/dom.ts';
import {createButton} from '../../core/ui/public.ts';
import {memberLabel, type Message, type Snapshot} from './client.ts';

const phases = {queued:'排队中', streaming:'正在输入', done:'', cancelled:'已停止', failed:'失败', interrupted:'已中断'};

export function timeline(host: HTMLElement, quote: (m: Message) => void, stop: (m: Message) => void) {
    const nodes = new Map<string,{message: Message; node: HTMLElement}>();
    const empty = el('p','peer-note','发一条消息试试。默认一位群友接话，点名字可以指定人。');
    host.setAttribute('aria-label','群聊消息');
    host.setAttribute('role','region');
    host.tabIndex = 0;
    function reset() {
        nodes.clear();
        host.replaceChildren(empty);
    }
    function jump(id: string) {
        const node = nodes.get(id)?.node;
        node?.scrollIntoView({block:'nearest'});
        node?.focus({preventScroll:true});
    }
    function render({room,messages}: Snapshot) {
        if (!messages.length) {reset();return;}
        const follow = !nodes.size || host.scrollHeight - host.clientHeight - host.scrollTop < 48;
        empty.remove();
        const byId = new Map(messages.map(m=>[m.id,m]));
        for (const m of messages) {
            const old = nodes.get(m.id);
            if (old?.message === m) continue;
            if (old && old.message.status === 'streaming' && m.status === 'streaming') {
                const body = old.node.querySelector('.peer-text');
                if (body) body.textContent = m.text || '…';
                old.message = m;
                continue;
            }
            const node = el('article',m.memberId ? 'peer-row' : 'peer-row peer-self');
            node.tabIndex = -1;
            node.dataset.messageId = m.id;
            node.dataset.phase = m.status;
            const header = el('header','peer-line');
            header.append(el('strong','',memberLabel(room,m.memberId)));
            const label = phases[m.status];
            if (label) header.append(el('span','peer-note',label));
            if (m.status === 'done') {
                header.append(createButton({label:'引用',size:'sm',onClick:()=>quote(m)}));
            } else if (m.status === 'queued' || m.status === 'streaming') {
                header.append(createButton({label:'停止',size:'sm',onClick:()=>stop(m)}));
            }
            node.append(header);
            const target = byId.get(m.replyTo);
            if (target && m.memberId) {
                header.append(createButton({label:'原问题',size:'sm',onClick:()=>jump(target.id)}));
            } else if (target) {
                const text = target.text.replace(/\s+/g,' ').slice(0,34);
                node.append(createButton({label:'↳ '+memberLabel(room,target.memberId)+'：'+text,size:'sm',onClick:()=>jump(target.id)}));
            }
            node.append(el('div','peer-text',m.text || (label ? '…' : '')));
            const audit = !m.memberId
                ? m.reason + (m.targets.length ? ' · '+m.targets.map(id=>memberLabel(room,id)).join('、') : '')
                : [m.reason,m.held ? '预占 '+m.held : '输入 '+m.input+' / 输出 '+m.output].join(' · ');
            node.append(el('small','peer-note',audit));
            if (old) {
                const hadFocus = old.node.contains(document.activeElement);
                old.node.replaceWith(node);
                if (hadFocus) node.focus({preventScroll:true});
            } else host.append(node);
            nodes.set(m.id,{message:m,node});
        }
        if (follow) host.scrollTop = host.scrollHeight;
    }
    return {reset,render};
}
