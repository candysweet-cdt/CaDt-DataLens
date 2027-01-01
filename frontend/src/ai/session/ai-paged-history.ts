// Read-only disk projection. A page is never assigned to a session's execution
// state: send, resume, edit, export and persistence still use the full replay.
import {el} from '../../core/dom.ts';
import {createButton} from '../../core/ui/public.ts';
import {conversationScrollState} from '../../core/conversation/conversation-scroll-state.ts';

type HistoryCandidate = {
    id: string;
    _stub?: boolean;
    _msgCount?: number;
    _archivedCount?: number;
    _historyBytes?: number;
    sideOf?: string;
};

export function prefersPagedHistory(session: HistoryCandidate) {
    return session._stub === true && !session.sideOf &&
        (Number(session._historyBytes || 0) >= 4*1024*1024 ||
            (Number(session._msgCount || 0) + Number(session._archivedCount || 0) >= 120));
}

type Page = {
    generation: string; start: number; total: number;
    messages: {index: number; mid: string; role: string; text: string; label?: string;
        images?: number; videos?: number; omitted?: boolean}[];
    ticks?: {index: number; mid: string; round: number; text: string; summary: string; steer: boolean}[];
};

export type HistoryRead = (id: string, generation: string, offset: number, limit: number) =>
    Promise<unknown> & {cancel?: () => void};

function pageFrom(response: unknown): Page {
    const r = response as Partial<Page> | null;
    if (!r || typeof r.generation !== 'string' || typeof r.start !== 'number' ||
        typeof r.total !== 'number' || !Array.isArray(r.messages)) {
        throw new Error('分页历史接口未返回有效结果');
    }
    return r as Page;
}

const PAGE_SIZE = 24;
type HistoryState = {
    id: string;
    session: HistoryCandidate;
    host: HTMLElement;
    panel: HTMLElement;
    header: HTMLElement;
    cards: HTMLElement;
    page: Page | null;
    ticks: NonNullable<Page['ticks']>;
    active: number;
    job?: ReturnType<HistoryRead>;
    pending: boolean;
    failed: boolean;
    loadFull: () => Promise<boolean>;
};

export function createPagedHistory(read: HistoryRead, onRail: () => void, onActive: (index: number) => void) {
    let state: HistoryState | null = null;
    let frame = 0;
    function cancel() {
        if (frame) cancelAnimationFrame(frame);
        frame = 0;
        try { state?.job?.cancel?.(); } catch { /* canceled transport, result still checked below */ }
        state = null;
    }
    function changeActive(s: HistoryState, index: number) {
        if (index === s.active) return;
        s.active = index;
        onActive(index);
    }
    function schedule() {
        if (!state?.page || frame) return;
        frame = requestAnimationFrame(() => {
            frame = 0;
            const s = state;
            if (!s?.page || s.pending || !s.panel.isConnected) return;
            const y = s.host.getBoundingClientRect().top + s.header.clientHeight + 4;
            const cards = Array.from(s.cards.children) as HTMLElement[];
            const first = cards.find(card => card.getBoundingClientRect().bottom > y) ?? cards.at(-1);
            const index = Number(first?.dataset.historyIndex);
            if (!Number.isFinite(index)) return;
            let active = -1;
            for (const tick of s.ticks) {
                if (tick.index > index) break;
                active = tick.index;
            }
            changeActive(s,active);
        });
    }
    function makeButton(label: string, callback: () => void, disabled = false) {
        return createButton({
            appearance: 'plain', className: 'app-btn ai-history-action', label, disabled, onClick: callback,
        });
    }
    function titleOf(row: Page['messages'][number]) {
        if (row.label) return row.label;
        if (row.role === 'user') return '你';
        if (row.role === 'assistant') return 'AI';
        if (row.role === 'tool') return '工具输出';
        return '记录';
    }
    function paintHeader(s: HistoryState, message?: string) {
        const page = s.page;
        const hint = el('div', 'ai-history-caption', message || (!page ? '正在读取索引；首次打开需要扫描日志，随时可以切走。' :
            (page.total ? '只读历史 · ' + (page.start + 1) + '–' + (page.start + page.messages.length) + ' / ' + page.total : '只读历史 · 暂无记录')));
        hint.setAttribute('role', 'status');
        s.header.replaceChildren(hint);
        const bar = el('div','ai-history-actions');
        if (page && !s.failed) {
            bar.append(makeButton('上一页', () => {void load(s,Math.max(0,page.start-PAGE_SIZE));},s.pending || page.start===0));
            bar.append(makeButton('下一页', () => {void load(s,page.start+page.messages.length);},s.pending || page.start+page.messages.length>=page.total));
        }
        bar.append(makeButton('最新历史', () => {void load(s,-1,undefined,true);},s.pending));
        bar.append(makeButton('完整载入 / 继续对话', () => {
            try { s.job?.cancel?.(); } catch { /* transport may have finished */ }
            s.job=undefined;
            s.pending=true;
            paintHeader(s,'正在完整重放会话…');
            void s.loadFull().then(ok => {
                if (state!==s || ok) return;
                s.pending=false;
                paintHeader(s,'完整载入未成功。只读快照仍可查看。');
            }).catch(() => {
                if (state!==s) return;
                s.pending=false;
                paintHeader(s,'完整载入未成功。');
            });
        },false));
        s.header.append(bar);
    }

    async function load(s: HistoryState, offset: number, selected?: number, fresh = false) {
        if (state !== s) return;
        conversationScrollState(s.host).setStickBottom(false);
        try { s.job?.cancel?.(); } catch { /* freshness guard below */ }
        const previous = fresh ? '' : s.page?.generation ?? '';
        const job = read(s.id,previous,offset,PAGE_SIZE);
        s.job = job;
        s.pending = true;
        s.failed = false;
        paintHeader(s,s.page ? '正在读取这一页…' : undefined);
        try {
            const page = pageFrom(await job);
            if (state!==s || s.job!==job) return;
            s.pending = false;
            s.page = page;
            if (!previous) s.ticks = page.ticks ?? [];
            const active = selected ?? page.start;
            s.active = -1;
            const rows = page.messages.map(row => {
                const card = el('article', 'ai-history-card');
                card.dataset.historyIndex = String(row.index);
                card.dataset.historyMid = row.mid;
                card.append(el('strong', 'ai-history-author', titleOf(row)));
                if (row.text) card.append(el('div', 'ai-history-text', row.text));
                if ((row.images || 0)+(row.videos || 0)>0 || row.omitted) {
                    card.append(el('div', 'ai-history-caption', row.omitted ? '这条记录较大，仅显示预览。完整载入后可查看。' :
                         '附件仅在完整会话中显示。'));
                }
                return card;
            });
            s.cards.replaceChildren(...rows);
            let round = -1;
            for (const tick of s.ticks) {
                if (tick.index > active) break;
                round = tick.index;
            }
            changeActive(s,round);
            onRail();
            const card = selected === undefined ? null : rows.find(r => Number(r.dataset.historyIndex)===selected);
            if (card) {
                card.classList.add('ai-history-selected');
                card.scrollIntoView({block:'center',behavior:'instant'});
            } else {
                s.host.scrollTop = offset < 0 ? s.host.scrollHeight : 0;
            }
            paintHeader(s);
        } catch {
            if (state!==s || s.job!==job) return;
            s.pending = false;
            s.failed = true;
            paintHeader(s,'这页无法读取，历史可能已更新。可重新载入最新历史，或完整载入。');
        }
    }

    function render(host: HTMLElement, session: HistoryCandidate, loadFull: () => Promise<boolean>): boolean {
        if (!prefersPagedHistory(session)) return false;
        if (state?.session===session) {
            if (!state.panel.isConnected) host.append(state.panel);
            return true;
        }
        cancel();
        const panel = el('section', 'ai-paged-history');
        const header = el('div', 'ai-history-header');
        const cards = el('div', 'ai-history-pages');
        panel.append(header,cards);
        host.replaceChildren(panel);
        state = {id:session.id,session,host,panel,header,cards,loadFull,ticks:[],active:-1,page:null,pending:false,failed:false};
        void load(state,-1);
        return true;
    }
    function snapshot(id: string) {
        if (!state || state.id!==id || !state.session._stub || !state.panel.isConnected) {
            cancel();
            return null;
        }
        return {sessionId:state.id,activeIndex:state.active,items:state.ticks};
    }
    function jump(index: number) {
        const s = state;
        if (!s?.page || !s.ticks.some(t => t.index === index)) return false;
        if (s.pending) return true;
        const card = s.cards.querySelector('[data-history-index="' + index + '"]');
        if (card) {
            conversationScrollState(s.host).setStickBottom(false);
            s.cards.querySelector('.ai-history-selected')?.classList.remove('ai-history-selected');
            card.classList.add('ai-history-selected');
            card.scrollIntoView({block:'center',behavior:'instant'});
            changeActive(s,index);
        } else void load(s,Math.max(0,index-5),index);
        return true;
    }
    return {render,snapshot,jump,schedule,cancel};
}
