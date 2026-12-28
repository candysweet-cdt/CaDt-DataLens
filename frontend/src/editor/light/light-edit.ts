import {createButton, createInput, createModal, installDialogDrag, installModalStack} from '../../core/ui/public.ts';
import {createAppEventBridge} from '../../core/app-events.ts';
import {createRuntimeAdapter, loadWailsRuntime} from '../../core/wails-runtime.ts';
import {aceModeFor} from '../../core/render/ace-mode.ts';
import {LightState, parsePosition} from './light-edit-model.ts';
import '../../styles/tokens.css';
import './light-edit.css';

type FileInfo = {
    path: string; name: string; content: string; large?: boolean; binary?: boolean;
    image?: boolean; enc: string; eol: string; hasBom?: boolean; heavy?: boolean;
};
type Reply = {
    file?: FileInfo; readOnly?: string; image?: string; draft?: string; ticket?: number;
    generation: number; action?: 'focus'|'switch'; changed?: boolean; notice?: string; line?: number; column?: number;
};
type Cursor = {row: number; column: number};
type AceEditor = {
    session: {
        setMode(mode: string): void; setUseWorker(use: boolean): void;
        setNewLineMode(mode: string): void;
        getUndoManager(): {reset(): void};
    };
    selection: {on(name: string, handler: () => void): void};
    setOptions(opts: Record<string, unknown>): void;
    setReadOnly(lock: boolean): void;
    on(event: string, handler: () => void): void;
    setValue(s: string, cursor: number): void;
    getValue(): string;
    getCursorPosition(): Cursor;
    getSelectionRange(): {start: Cursor; end: Cursor};
    getFirstVisibleRow(): number; getLastVisibleRow(): number;
    execCommand(key: string): void;
    gotoLine(row: number, column: number, animate: boolean): void;
    resize(): void; focus(): void; destroy(): void;
};
type Stage = {surface: HTMLElement; editor?: AceEditor; file: FileInfo; reason: string};
const el = (id: string) => document.getElementById(id)!;
const nav = document.querySelector('nav')!;
installModalStack(window);
installDialogDrag(window);
let closeQuestion: ((choice: string) => void) | undefined;
const state = new LightState();

// ===== 轻编辑器基础工具（提示 / 询问 / 错误文案） =====
function notify(value: string, alert = false) {
    const status = el('message');
    status.textContent = status.title = value;
    status.classList.toggle('alert', alert);
}
function errorText(e: unknown) { return String((e as {message?: string})?.message || e); }
function ask(title: string, detail: string, choices: [string, string][], input?: HTMLInputElement) {
    return new Promise<string>(resolve => {
        const body = document.createElement('div');
        body.textContent = detail;
        if (input) body.append(input);
        const finish = (choice: string) => {
            if (closeQuestion !== finish) return;
            closeQuestion = undefined;
            modal.close();
            for (const node of [el('toolbar'), nav, el('content')]) node.inert = false;
            resolve(choice);
        };
        const buttons = choices.map(([key, label], i) =>
            createButton({label, appearance:'plain', className: i === choices.length - 1 ? 'primary' : '',
                onClick: () => finish(key)}));
        const modal = createModal({id: 'light-edit-ask', ariaLabel: title, mask: 'auto', onClose: () => finish('cancel'),
            initialFocus: input || buttons.find(b => b.textContent === '取消') || buttons[buttons.length - 1]});
        modal.open({title, body, footer: buttons, showClose: false});
        closeQuestion = finish;
        for (const node of [el('toolbar'), nav, el('content')]) node.inert = true;
        if (input) {
            input.onkeydown = e => {
                if (!e.isComposing && e.key === 'Enter') finish('go');
            };
        }
    });
}

// ===== 模式加载与舞台准备 =====
// Only locally vendored Ace mode names derived from the shared extension table.
// Never build a script path from a raw filename or remote plugin.
async function loadMode(mode: string): Promise<string> {
    const ace = window.ace;
    if (!ace || !/^ace\/mode\/[a-z0-9_]+$/.test(mode)) return 'ace/mode/text';
    if (ace.require(mode)) return mode;
    const id = mode.split('/').pop();
    await new Promise<void>(resolve => {
        const script = document.createElement('script');
        script.onload = script.onerror = () => resolve();
        script.src = '/vendor/ace/mode-' + id + '.js';
        document.head.append(script);
    });
    return ace.require(mode) ? mode : 'ace/mode/text';
}

async function prepareStage(reply: Reply): Promise<Stage> {
    const file = reply.file!;
    const reason = reply.readOnly || '';
    const surface = document.createElement('div');
    const stage: Stage = {file, surface, reason};
    if (reply.image) {
        const image = new Image();
        image.alt = file.name;
        image.src = reply.image;
        surface.appendChild(image);
    } else if (file.large || file.binary || (reason && !file.content)) {
        surface.className = 'hint';
        surface.textContent = reason || '请在完整界面中打开此文件。';
    } else {
        if (!window.ace) throw new Error('无法加载内置编辑器。');
        const mode = await loadMode(file.heavy ? 'ace/mode/text' : aceModeFor(file.name));
        const ed: AceEditor = window.ace.edit(surface);
        stage.editor = ed;
        try {
            ed.setOptions({fontFamily: 'Cascadia Mono, Consolas, monospace', fontSize: 14,
                showPrintMargin: false, highlightActiveLine: true, wrap: !file.heavy,
                useWorker: false, showFoldWidgets: !file.heavy, readOnly:true});
            ed.session.setUseWorker(false);
            ed.session.setMode(mode);
            ed.setValue(file.content, -1);
            ed.session.setNewLineMode('unix');
            ed.session.getUndoManager().reset();
        } catch (e) {ed.destroy(); throw e;}
    }
    return stage;
}

type InstallWindow = (runtime: ReturnType<typeof createRuntimeAdapter>) => void;

// ===== 编辑器启动与后端调用 =====
export function startLightEditor(installWindow: InstallWindow) {
    void run(installWindow).catch(e => notify(errorText(e), true));
}

async function run(installWindow: InstallWindow) {
    const rt = await loadWailsRuntime();
    if (!rt) throw new Error('请从文件树或文件标签打开轻量编辑窗口。');
    const runtime = createRuntimeAdapter(rt);
    installWindow(runtime);
    const name = await rt.Window.Name();
    let stage: Stage | undefined;
    let timer = 0;
    let writing = false;
    let composing = false;
    let hold = '';
    let disposed = false;
    let quitRound = '';
    let quitLastRound = '';
    const quitInFlight = new Set<string>();
    let queue: Promise<void> = Promise.resolve();
    let latestDraft = -1;
    let viewTimer = 0;
    let savedText = '';

    const invoke = (command: string, text = '', revision = state.revision, generation = state.generation) =>
        rt.Call.ByName('main.App.LightEditor', command, generation, revision, text) as Promise<Reply>;
    const content = () => stage?.editor?.getValue() || '';
// ===== 脏标记、光标与视图上报 =====
    function mark() {
        if (!stage) return;
        const title = (state.dirty ? '● ' : '') + stage.file.name + ' · 轻量编辑';
        document.title = title;
        el('filename').textContent = title;
        el('filename').title = stage.file.path;
        void rt!.Window.SetTitle(title);
        el('content').title = '';
        el('format').title = stage.file.path;
        el('format').textContent = (stage.file.enc || '').toUpperCase() + (stage.file.hasBom ? ' BOM' : '') +
            (stage.file.binary ? '' : '  ' + (stage.file.eol || 'lf').toUpperCase());
    }
    function cursor() {
        const p = stage?.editor?.getCursorPosition();
        el('position').textContent = p ? (p.row+1) + ':' + (p.column+1) : '';
    }
    // Deliberately send only coordinates, never selected text, file contents
    // or draft bodies. Revisions are checked again at the host.
    async function reportView(focused=false) {
        clearTimeout(viewTimer);
        if (!stage || disposed) return;
        const ed=stage.editor, pos=ed?.getCursorPosition();
        const sel=ed?.getSelectionRange();
        const selection=sel && (sel.start.row!==sel.end.row || sel.start.column!==sel.end.column)
            ? {fromLine:sel.start.row+1,fromColumn:sel.start.column+1,toLine:sel.end.row+1,toColumn:sel.end.column+1}
            : undefined;
        const view={line:pos ? pos.row+1:0,column:pos ? pos.column+1:0,
            firstVisibleLine:ed ? Math.max(1,ed.getFirstVisibleRow()+1):0,
            lastVisibleLine:ed ? Math.max(1,ed.getLastVisibleRow()+1):0,
            readOnly:state.readOnly,selection};
        await invoke(focused?'focus':'metadata',JSON.stringify(view));
    }
    function scheduleView(focused=false) {
        if(disposed || state.frozen) return;
        clearTimeout(viewTimer);
        viewTimer=window.setTimeout(()=>{
            if (!state.frozen) void reportView(focused).catch(e=>console.warn('轻量窗口位置回执失效',e));
        },focused?0:125);
    }
// ===== 编辑锁与绘制 =====
    function lock() {
        state.frozen = writing || !!hold;
        stage?.editor?.setReadOnly(state.readOnly || state.frozen);
        for (const [id, node] of controls) {
            node.disabled = state.frozen || !stage ||
                (['save','undo','redo','replace'].includes(id) && state.readOnly) ||
                (['copy','find','goto'].includes(id) && !stage.editor);
        }
    }
    function paint() {
        if (disposed || !stage) return;
        notify(state.conflict ? '磁盘版本已变化，原文未覆盖' : stage.reason || (state.dirty ?
            (latestDraft === state.revision ? '未保存 · 已留恢复草稿' : '未保存') : '已同步'), state.conflict);
    }
// ===== 草稿持久化与自动保存 =====
    function persist(job: () => Promise<void>) {
        queue = queue.then(job).catch(e => notify('草稿未写入：' + errorText(e),true));
        return queue;
    }
    function scheduleDraft() {
        clearTimeout(timer);
        timer = window.setTimeout(() => {if (!writing && !hold && !composing) void flush();},700);
    }
    function flush() {
        clearTimeout(timer);
        if (!stage?.editor || !state.dirty || latestDraft === state.revision) return queue;
        const rev = state.revision;
        const gen = state.generation;
        const text = content();
        return persist(async () => {
            const reverted = text === savedText && !state.conflict;
            await invoke(reverted ? 'clear' : 'draft',reverted ? '' : text,rev,gen);
            if (gen !== state.generation || rev !== state.revision) return;
            if (reverted) state.saved(gen,rev);
            latestDraft = rev;
            mark();paint();
        });
    }
// ===== 变更与独占模式 =====
    function onChange() {
        const wasDirty = state.dirty;
        if (!state.edited()) return;
        if (!wasDirty) {
            const rev = state.revision, gen = state.generation;
            void persist(async () => {await invoke('edit','',rev,gen);});
            mark();paint();
        }
        scheduleDraft();
        scheduleView();
    }
    async function exclusive(job: () => Promise<unknown>) {
        if (writing || hold || disposed) return;
        if (composing) {notify('请先完成输入法组词。',true);return;}
        writing = true; lock();
        try {await queue;await job();}
        catch (e) {notify(errorText(e),true);}
        finally {
            writing=false;lock();
            if (!hold) stage?.editor?.focus();
            if (state.dirty && !hold && latestDraft !== state.revision) scheduleDraft();
        }
    }
    async function copy() {
        const result = await invoke('copy',content());
        if (result.notice) notify(result.notice);
    }
// ===== 保存、离开拦截与崩溃恢复 =====
    async function save() {
        if (!state.dirty || !stage?.editor || state.readOnly) return !state.dirty;
        const gen=state.generation,rev=state.revision,text=content();
        const r=await invoke('save',text);
        if (r.changed) {
            state.conflict=true;
            await flush();paint();
            const answer = await ask('文件已在其他地方修改',
                hold ? '未覆盖磁盘文件。请保留或另存，确认后再关闭。' : '未覆盖磁盘文件。你可以保留当前编辑、另存为新文件，或放弃本窗口的修改并重新加载。',
                [['cancel','保留编辑'],...(hold ? [] : [['reload','放弃并重载'] as [string,string]]),['copy','另存副本']]);
            if (answer==='copy') await copy();
            if (answer==='reload') await mount('reload',true);
            return false;
        }
        if (!state.saved(gen,rev)) return false;
        savedText=text;
        latestDraft=rev;
        clearTimeout(timer);
        mark();paint();
        if (r.notice) notify(r.notice,true);
        return true;
    }
    async function beforeLeave() {
        if (!state.dirty) return 'clean';
        const answer=await ask('保存对“'+stage?.file.name+'”的修改？','保存会校验磁盘版本。放弃将丢弃当前编辑和恢复草稿。',
            [['cancel','取消'],['discard','放弃修改'],['save','保存']]);
        if (answer==='discard') return 'discard';
        if (answer==='save' && await save()) return 'clean';
        return 'cancel';
    }
    async function recover(r: Reply) {
        if (r.draft == null) return;
        const canRecover=!!stage?.editor && !state.readOnly;
        const answer=await ask(r.changed ? '草稿与磁盘版本不同' : '找到上次的恢复草稿',
            '原文件不会被自动改写。'+(r.changed ? '草稿基线已过期，恢复后请另存副本。' : '恢复后仍需手动保存。'),
            [['discard','丢弃草稿'],['copy','另存副本'],...(canRecover ? [['recover','恢复草稿'] as [string,string]] : [])]);
        if (answer==='discard') {await invoke('clear');return;}
        if (answer==='copy') await invoke('copy',r.draft);
        if (!canRecover || answer!=='recover') {
            state.readOnly=true;
            if (stage) stage.reason='草稿已保留 · 当前只读，点击重载可重新处理';
            paint();
            return;
        }
        const res=await invoke('recover',r.draft);
        stage!.editor!.setValue(r.draft,-1);
        stage!.editor!.session.setNewLineMode('unix');
        stage!.editor!.session.getUndoManager().reset();
        state.dirty=true;state.conflict=!!res.changed;
        latestDraft=0;
        mark();paint();
    }
// ===== 挂载与对外动作 =====
    async function mount(command: 'boot'|'choose'|'drop'|'reload'|'action',discard=false,token='') {
        const result=await invoke(command,token);
        if (result.action==='focus') {
            if (result.line) stage?.editor?.gotoLine(result.line,Math.max(0,(result.column||1)-1),false);
            await reportView(true);
            return true;
        }
        if (!result.file || !result.ticket) return;
        const next=await prepareStage(result);
        let mounted=false;
        try {
            const wasDirty=state.dirty;
            const decision=discard ? 'discard' : await beforeLeave();
            // Saving this very file invalidates the snapshot staged before confirmation.
            if (command==='reload' && wasDirty && decision==='clean') return;
            if (decision==='cancel') return;
            const r=await invoke(decision==='discard' ? 'discard-commit' : 'commit','',result.ticket,result.generation);
            clearTimeout(timer);
            const previous=stage;
            stage=next;
            mounted=true;
            state.mounted(r.generation,!!next.reason);
            previous?.editor?.destroy();
            el('content').replaceChildren(next.surface);
            savedText=content();
            latestDraft=-1;
            next.editor?.resize();
            next.editor?.selection.on('changeCursor',()=>{cursor();scheduleView();});
            next.editor?.selection.on('changeSelection',()=>scheduleView());
            next.editor?.on('change',onChange);
            if (result.line) next.editor?.gotoLine(result.line,Math.max(0,(result.column||1)-1),false);
            cursor();mark();paint();
            if (result.draft != null) {
                try { await recover(result); }
                catch (e) {
                    state.readOnly=true;
                    stage.reason='恢复失败，已保留草稿 · '+errorText(e);
                    paint();
                }
            }
            await reportView(true);
            await invoke('ready');
            return true;
        } finally {if (!mounted) next.editor?.destroy();}
    }
    async function check() {
        if (!stage || state.frozen || composing || state.readOnly) return;
        const gen=state.generation,rev=state.revision;
        try {
            const r=await invoke('check');
            if (gen===state.generation && rev===state.revision && r.changed) {state.conflict=true;paint();}
        } catch(e) {if (gen===state.generation) notify(errorText(e),true);}
    }
    async function goTo() {
        const {control}=createInput({placeholder:'行:列，如 24:5'});
        control.setAttribute('aria-label','行号和列号');
        if (await ask('转到行列','',[['cancel','取消'],['go','定位']],control)!=='go') return;
        const p=parsePosition(control.value);
        if (!p) {notify('请输入有效行列，如 24:5',true);return;}
        stage?.editor?.gotoLine(p[0],p[1]-1,false);
    }
    const controls=new Map<string,HTMLButtonElement>();
    function action(id: string,label: string,fn: () => void,cls='') {
        const b=createButton({label,appearance:'plain',className:cls,onClick:fn});
        b.dataset.action=id;
        nav.appendChild(b);controls.set(id,b);
    }
    action('save','保存',()=>void exclusive(async()=>{await save();}),'primary');
    action('copy','另存副本',()=>void exclusive(copy));
    action('undo','撤销',()=>stage?.editor?.execCommand('undo'),'optional');
    action('redo','重做',()=>stage?.editor?.execCommand('redo'),'optional');
    action('find','查找',()=>stage?.editor?.execCommand('find'));
    action('replace','替换',()=>stage?.editor?.execCommand('replace'),'optional');
    action('goto','行列',()=>void exclusive(goTo),'optional');
    action('reload','重载',()=>void exclusive(()=>mount('reload')));
    action('choose','切换文件',()=>void exclusive(()=>mount('choose')));
    action('full','完整界面',()=>void exclusive(async()=>{
        const p=stage?.editor?.getCursorPosition();
        await invoke('full',p ? (p.row+1)+':'+(p.column+1) : '1:1');
        if (state.dirty) notify('未保存的编辑仍留在本窗');
    }));
    window.addEventListener('focus',()=>{scheduleView(true);void check();});
    window.addEventListener('resize',()=>scheduleView());
    el('content').addEventListener('scroll',()=>scheduleView(),true);
    window.addEventListener('blur',()=>{if(!state.frozen&&!composing)void flush();});
    window.addEventListener('compositionstart',()=>{composing=true;},true);
    window.addEventListener('compositionend',()=>{composing=false;if(state.dirty)scheduleDraft();},true);
    window.addEventListener('keydown',e=>{
        if (e.isComposing || composing || closeQuestion || !e.ctrlKey || e.altKey) return;
        const key=e.key.toLowerCase();
        const id=key==='s' ? (e.shiftKey ? 'copy':'save') : key==='o' ? 'choose' : key==='g' ? 'goto' : '';
        if (id || key==='w') {
            e.preventDefault();e.stopPropagation();
            if (key==='w') void rt.Window.Close();
            else controls.get(id)?.click();
        }
    },true);
    const bridge = createAppEventBridge({rt:runtime, windowName:name});
    const subscriptions = [
        bridge.onWindow('light-window-action',async (token: unknown)=>{
            if (typeof token!=='string' || !token) return;
            let success=false;
            await exclusive(async()=>{success=!!await mount('action',false,token);});
            await invoke(success?'action-done':'action-decline',token)
                .catch(e=>console.warn('轻量窗口操作未确认',e));
        }),
        bridge.onWindow('light-editor-goto',(target: unknown)=>{
            const p=typeof target==='string' && parsePosition(target);
            if (p && !state.frozen && !composing) stage?.editor?.gotoLine(p[0],p[1]-1,false);
        }),
        bridge.onWindow('light-editor-drop',()=>void exclusive(()=>mount('drop'))),
        bridge.onWindow('light-close-cancel',(token: unknown)=>{
            if (hold!==token) return;
            hold='';
            closeQuestion?.('cancel');
            lock();notify('关闭已取消，编辑已保留。');
        }),
        bridge.onWindow('light-close-request',async (data: unknown)=>{
            if (typeof data !== 'string' || !data) return;
            if (hold || writing || composing || !stage) {
                await invoke('cancel',data).catch(err=>console.warn('轻量窗口取消关闭未确认',err));
                notify('请先完成当前操作，再关闭窗口。',true);return;
            }
            hold=data;lock();
            try {
                await queue;
                const choice=await beforeLeave();
                if (hold!==data) return;
                await invoke(choice==='cancel' ? 'cancel':'approve',data);
            } catch(e) {
                await invoke('cancel',data).catch(err=>console.warn('轻量窗口取消关闭未确认',err));
                if (hold===data) hold='';
                lock();notify(errorText(e),true);
            }
        }),
        bridge.onApp('app-graceful-quit', async (payload: unknown) => {
            const round = typeof payload === 'string' ? payload :
                payload && typeof payload === 'object' && typeof (payload as {round?: unknown}).round === 'string'
                    ? (payload as {round: string}).round : '';
            if (!round || round === quitLastRound || quitInFlight.has(round)) return;
            quitInFlight.add(round);
            quitRound = round;
            const priorWriting = writing;
            writing = true; lock();
            try {
                await flush();
                if (state.dirty && latestDraft !== state.revision) {
                    throw new Error('草稿尚未写入');
                }
                if (quitRound !== round) return;
                await rt.Call.ByName('main.App.AppGracefulQuitAck', round);
                quitLastRound = round;
            } catch (e) {
                if (quitRound === round) {
                    quitRound = '';
                    writing = priorWriting; lock();
                    notify('退出前保存失败：' + errorText(e), true);
                }
            } finally {
                quitInFlight.delete(round);
            }
        }),
        bridge.onApp('app-graceful-quit-canceled', (payload: unknown) => {
            const round = typeof payload === 'string' ? payload :
                payload && typeof payload === 'object' && typeof (payload as {round?: unknown}).round === 'string'
                    ? (payload as {round: string}).round : '';
            if (!round || quitRound !== round) return;
            quitRound = '';
            writing = false; lock();
            notify('退出已取消，编辑已保留。');
        }),
    ];
    window.addEventListener('pagehide',()=>{
        subscriptions.forEach(unsubscribe => unsubscribe());
        disposed=true;clearTimeout(timer);clearTimeout(viewTimer);stage?.editor?.destroy();
    },{once:true});
    await exclusive(()=>mount('boot'));
    if (!stage) {
        el('content').replaceChildren(createButton({label:'重新打开',onClick:()=>location.reload()}));
    }
}
