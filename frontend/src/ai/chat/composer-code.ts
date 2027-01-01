// composer-code.ts：胶囊内只给短摘录着色；小编辑器始终读完整原文，围栏不进编辑区。
// 不走 Markdown / 活卡 / 脚本加载链；宿主验证原子身份并独占历史和写回。
import DOMPurify from 'dompurify';
import {el} from '../../core/dom.ts';
import {aceModeFor} from '../../core/render/ace-mode.ts';
import hljs from '../../core/render/view-highlight.ts';
import {createButton,createTextarea,openModal} from '../../core/ui/public.ts';
import type {ComposerAtom} from './composer-document.ts';

const maxBlock=65536; // 与 composer-entities 的 block 和消息恢复上限一致，含围栏。
type CodeBlock={prefix:string;body:string;suffix:string;language:string};

// 无语言标记时只认少量强特征，不在粘贴/重绘路径上对全部语法做 highlightAuto。
function guessLanguage(body:string) {
    const sample=body.slice(0,1200);
    if(/^[\[{]/.test(sample)) return 'json';
    if(/^(?:diff --git |@@ -\d|\+\+\+ )/m.test(sample)) return 'diff';
    if(/^\s*(?:select|insert into|create table)\s+/im.test(sample)) return 'sql';
    if(/^\s*(?:package|func)\s+/m.test(sample)) return 'go';
    if(/^\s*(?:(?:async )?def\s+|from\s+\S+\s+import\b|class\s+\w+.*:)/m.test(sample)) return 'py';
    if(/^\s*#include\b/m.test(sample)) return 'cpp';
    if(/^\s*(?:export )?(?:async )?(?:class|interface|function|const|let|import)\s+/m.test(sample)) return 'ts';
    return '';
}

export function composerCodeBlock(item:ComposerAtom):CodeBlock|undefined {
    const raw=item.raw;
    if(item.kind!=='block' || item.showRaw || !raw || raw.length>maxBlock) return;
    const fence=/^(```([\w+.-]*)\r?\n)([\s\S]*?)(\r?\n```)$/.exec(raw);
    const body=fence?.[3] ?? raw;
    return {prefix:fence?.[1] || '',body,suffix:fence?.[4] || '',
        language:fence?.[2].toLowerCase() || guessLanguage(body)};
}

// 编辑控件输出 LF。保留原始的围栏、换行风格和所有有效空白；不截断、不做 JSON 重序列化。
export function editedComposerBlock(block:CodeBlock,value:string):{raw?:string;error?:string} {
    const {prefix,body,suffix}=block;
    const tooLong='含围栏最多 65,536 个字符';
    if(value.length+prefix.length+suffix.length>maxBlock) return {error:tooLong};
    if(value===body.replace(/\r\n?/g,'\n')) return {};
    if(prefix && /^ {0,3}`{3,}[ \t]*$/m.test(value)) return {error:'正文中有与外层冲突的结束围栏'};
    const crlf=prefix ? prefix.endsWith('\r\n') : body.includes('\r\n');
    const raw=prefix+(crlf?value.replace(/\n/g,'\r\n'):value)+suffix;
    return raw.length>maxBlock ? {error:tooLong} : {raw};
}

// sample 已由预览层按字符数和行数截断。仅接受还原文本与输入逐字一致的着色片段。
export function paintComposerCode(span:HTMLElement,block:CodeBlock,sample:string) {
    const {language,prefix,body}=block;
    if(!language || language.length>32 || !hljs.getLanguage(language) || !sample.startsWith(prefix)) return;
    const text=sample.slice(prefix.length,prefix.length+body.length);
    if(!text) return;
    try {
        const highlighted=hljs.highlight(text,{language,ignoreIllegals:true});
        const fragment=DOMPurify.sanitize(highlighted.value,{
            ALLOWED_TAGS:['span'],ALLOWED_ATTR:['class'],RETURN_DOM_FRAGMENT:true,
        });
        if(fragment.textContent===text) span.replaceChildren(prefix,fragment,sample.slice(prefix.length+text.length));
    } catch { /* 不支持的语法或着色失败保留原有纯文本摘录。 */ }
}

// 只取共享扩展名表映射且页面已预载的 Ace 模式，绝不把用户提供的字符串当作模块路径。
const aliases=new Map(Object.entries({javascript:'js',typescript:'ts',python:'py',golang:'go',
    rust:'rs',ruby:'rb',kotlin:'kt',csharp:'cs',powershell:'ps1',shell:'sh',cadt:'cdt'}));
function aceMode(language:string) {
    if(!/^[a-z0-9_+]{1,32}$/.test(language)) return 'ace/mode/text';
    const mode=aceModeFor('code.'+(aliases.get(language) || language));
    return /^ace\/mode\/[a-z0-9_]+$/.test(mode) && window.ace?.require?.(mode)?.Mode ? mode : 'ace/mode/text';
}

function mountEditor(host:HTMLElement,block:CodeBlock) {
    const ace=window.ace;
    if(ace?.edit) {
        const surface=el('div','composer-code-ace');
        host.append(surface);
        let editor;
        try {
            const ed=editor=ace.edit(surface);
            ed.session.setUseWorker(false);
            ed.setOptions({useWorker:false,showPrintMargin:false,fontSize:14,tabSize:4,wrap:true});
            ed.session.setMode(aceMode(block.language));
            ed.setValue(block.body,-1);
            ed.session.setNewLineMode('unix');
            ed.session.getUndoManager().reset();
            surface.querySelector('textarea')?.setAttribute('aria-label','代码正文');
            ed.focus();
            return {read:():string=>ed.getValue(),dispose:()=>ed.destroy()};
        } catch {
            // 轻量窗口未完整加载 Ace 时仍可无损编辑原文。
            editor?.destroy?.();
            surface.remove();
        }
    }
    const {element,control}=createTextarea({value:block.body,spellcheck:false,attrs:{'aria-label':'代码正文'}});
    host.append(element);
    control.focus();
    return {read:()=>control.value,dispose:()=>element.remove()};
}

export function openComposerBlockEditor(block:CodeBlock,valid:()=>boolean,saveBlock:(raw:string)=>boolean) {
    const host=el('div','composer-code-surface');
    const error=el('span','composer-code-error');
    error.setAttribute('role','alert');
    const cancel=createButton({label:'取消',onClick:close});
    const save=createButton({label:'保存',variant:'primary',onClick:confirm});
    const modal=openModal({id:'composer-code-editor',mask:'auto',cardClass:['composer-code-editor'],
        restoreFocus:true,onClose:dispose}, {title:'编辑代码块',icon:'code',body:host,footer:[error,cancel,save]});
    let editor:ReturnType<typeof mountEditor>|undefined=mountEditor(host,block);
    function dispose() {
        editor?.dispose();
        editor=undefined;
    }
    function close() {
        dispose();
        modal.close();
    }
    function confirm() {
        if(!editor || !host.isConnected) return;
        if(!valid()) {
            error.textContent='输入内容已变化，请重新打开代码块';
            return;
        }
        const result=editedComposerBlock(block,editor.read());
        if(result.error) error.textContent=result.error;
        else if(result.raw!==undefined && !saveBlock(result.raw)) error.textContent='代码块已失效或格式不再匹配，未保存';
        else close();
    }
}
