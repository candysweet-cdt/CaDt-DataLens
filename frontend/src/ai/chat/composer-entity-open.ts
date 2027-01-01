// composer-entity-open.ts：仅在用户显式操作时打开已验证的链接、源位置或只读预览。
// 子视图沿用目标会话的根；插件和代码块只作文本，不执行其中的命令。
import type {AIComposerDeps} from './ai-composer.ts';
import type {ComposerAtom} from './composer-document.ts';
import {composerDisplayPolicy} from '../../core/ai-settings/composer-display.ts';
import {composerObjectHub,OBJECT_KINDS,objectStateLabels} from '../../core/ai-settings/composer-objects.ts';
import {openComposerVideo} from './composer-preview.ts';
import {composerEntityRegistry,composerFileTarget,detectComposerEntity,parseComposerLocator,type ComposerFileTarget} from './composer-entities.ts';
import {aiIsAbsolutePath} from '../core/ai-path.ts';

// 选区和 @ 引用保存的是实物绝对路径（可来自工作区外的已打开标签）。
// 不用面板当前目录补全残缺的旧附件，否则会打开另一会话的同名文件。
export function openComposerReference(open:AIComposerDeps['openTargets']|null,item:(Parameters<typeof composerFileTarget>[1] & {path?:string})|undefined) {
    if(!open || !item?.path || !aiIsAbsolutePath(item.path)) return;
    const target=composerFileTarget(item.path,item);
    if(target) return open([target]);
}

export function navigateComposerTarget(ctx:AIComposerDeps,target:ComposerFileTarget|{url:string},session:unknown) {
    if('url' in target) return ctx.navigation?.openComposerLink?.(target.url);
    try {
        const path=session && ctx.navigation?.resolveComposerPath?.(target.path,session);
        if(typeof path==='string' && path && ctx.openTargets) return ctx.openTargets([{...target,path}]);
        ctx.flash('当前窗口无法打开此文件',true);
    } catch(error) {ctx.flash(String((error as Error).message || error),true);}
}

export function openComposerEntity(ctx:AIComposerDeps,item:ComposerAtom,session:unknown=ctx.currentSession()) {
    const {backend,flash}=ctx;
    const policy=composerDisplayPolicy(ctx.settings);
    const doc=(name:string,text:string)=>ctx.openVirtualDoc(name,text,{readOnlyFixed:true,viewKind:'document'});
    if(item.kind==='video') {
        if(policy.enabled('mediaPreview')) openComposerVideo(item,flash);
        else flash('媒体预览已关闭');
        return;
    }
    if(item.kind==='internal') {
        const raw=item.raw || '';
        const locator=policy.enabled(item.kind) && parseComposerLocator(raw);
        if(!locator) return flash('此引用已失效，可右键查看原文',true);
        const ops=ctx.navigation?.openComposerObject;
        const unavailable=()=>flash('无法定位引用对象',true);
        if(locator.route==='memo' && ops?.memo) ops.memo(raw);
        else if(locator.route==='page' && ops?.page) ops.page(locator.id);
        else if(locator.route==='message' && ops?.message)
            void ops.message(locator.id,locator.index).then(ok=>{if(!ok) unavailable();},unavailable);
        else unavailable();
        return;
    }
    const safe=item.raw && detectComposerEntity(item.raw,policy.enabled,item.kind);
    if(!safe) return flash('此引用已失效，可右键查看原文',true);
    const {kind,target}=safe;
    if(Object.hasOwn(OBJECT_KINDS,kind)) {
        const hub=composerObjectHub(),id=(session as {id?:string})?.id;
        const owner=id && hub?.context(id);
        if(!owner || !hub || !target) return flash('此对象不可用',true);
        void hub.resolve(owner,target).then(result=>{
            const state=objectStateLabels[result.state];
            if(result.state==='expired' || result.state==='denied') return flash(state+'，可右键查看原文',true);
            if(result.open) {result.open();flash(state);}
            else doc(`${state} · ${composerEntityRegistry.get(kind)?.label}.txt`,result.text || state);
        }).catch(()=>flash('无法查看此对象',true));
        return;
    }
    if(kind==='block' || kind==='plugin') return doc(safe.label.slice(0,64)+'.txt',safe.raw!);
    if(!target) return;
    if(kind==='url'||kind==='markdown'||kind==='issue') {
        if(ctx.navigation?.openComposerLink) ctx.navigation.openComposerLink(target);else flash('当前窗口无法打开链接',true);
        return;
    }
    if(kind==='path' || kind==='location') {
        const file=composerFileTarget(target,safe);
        if(file) return navigateComposerTarget(ctx,file,session);
        return flash('此引用已失效，可右键查看原文',true);
    }
    try {
        if(kind==='commit') {
            const root=ctx.navigation?.resolveComposerPath?.('.',session) || ctx.getScopeRoot?.();
            if(!root || !backend?.GitGraphCommitBody) return flash('请先打开 Git 工作区',true);
            void Promise.all([backend.GitGraphCommitBody(root,target),backend.GitGraphCommits?.(root,target,1,0)])
                .then(([body,page])=>{
                    const commit=(page as {commits?:{subject:string;sha:string;author:string;date:string}[]})?.commits?.[0];
                    const summary=commit?[commit.subject,commit.sha,commit.author,commit.date].join('\n'):target;
                    doc('提交 '+target.slice(0,10)+'.txt',summary+(body?'\n\n'+body:''));
                }).catch(()=>flash('当前仓库未找到此提交',true));
            return;
        }
        if(!session) return flash('当前窗口无法解析此路径',true);
        const path=ctx.navigation?.resolveComposerPath?.(target,session);
        if(!path) return flash('当前窗口无法解析此路径',true);
        if(kind==='directory' && backend?.ShowInFolder) {
            void backend.ShowInFolder(path).catch(()=>flash('无法定位目录',true));return;
        }
        if(!ctx.openTargets) return flash('当前窗口无法打开文件',true);
        return ctx.openTargets([{path,line:0,column:0}]);
    } catch(error) {flash(String((error as Error).message||error),true);}
}
