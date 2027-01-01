// composer-editor.ts：输入宿主与编辑器分离。普通 textarea 直接使用原生控件；
// 结构化编辑器按宿主登记独立端口，不修改 DOM 原型或向元素伪造 value。
export type ComposerControl = {
    value: string; readonly logicalText?: string; readonly revision?: number;
    selectionStart: number; selectionEnd: number; disabled: boolean; readOnly: boolean; placeholder: string;
    setSelectionRange(start: number, end: number): void;
    setRangeText(text: string, start: number, end: number, mode: 'end'): void;
    readonly selectedLength?: number;
    pastePlain?: (text: string, ticket?: string) => void;
    insertObject?:(target:import('../ai-settings/composer-objects.ts').ObjectTarget,range?:{anchor:number;focus:number})=>boolean;
    entityEnabled?: (kind:string)=>boolean;
    sessionSpans?: () => {start:number;id:string}[];
    resetDocument?: (text:string,spans?:{start:number;id:string}[]) => void;
    refresh?: () => void;
};
const controls = new WeakMap<HTMLElement, ComposerControl>();
export function bindComposerControl(host: HTMLElement, editor: ComposerControl) {
    controls.set(host, editor);
    return () => { if (controls.get(host) === editor) controls.delete(host); };
}
export function composerControl(host: HTMLElement): ComposerControl {
    return controls.get(host) ?? host as HTMLTextAreaElement;
}
// 主面板、工作侧聊和展开页默认共用结构化输入；显式指定 0 时保留原生控件。
export function composerInputHost(input: HTMLTextAreaElement): HTMLElement {
    if (typeof location === 'undefined' || new URLSearchParams(location.search).get('richComposer') === '0') return input;
    if (input.classList?.contains('composer-editable')) return input;
    const host = input.ownerDocument.createElement('div');
    host.className = input.className;
    if (input.id) host.id = input.id;
    host.classList.add('composer-editable');
    host.setAttribute('role','textbox');
    host.setAttribute('aria-multiline','true');
    host.setAttribute('aria-label',input.getAttribute('aria-label') || input.placeholder || '消息');
    host.dataset.placeholder = input.placeholder;
    host.dataset.empty='true';
    host.spellcheck=false;
    host.contentEditable='true';
    input.replaceWith(host);
    return host;
}
