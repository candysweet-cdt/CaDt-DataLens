// @ts-check
// Composer 显示偏好：设置页、输入区与消息共用清单。text 保留正文，atom 对应实物附件；
// decoration 和 preview 仅影响呈现，不创建行内节点。总开关不覆盖子项。
export const COMPOSER_ENTITY_SPECS = [
    {kind:'image', key:'aiComposerImageMode', label:'图片', group:'行内附件', form:'atom'},
    {kind:'video', key:'aiInlineVideo', label:'视频附件', group:'行内附件', form:'atom'},
    {kind:'file', key:'aiInlineFile', label:'文件附件', group:'行内附件', form:'atom'},
    {kind:'paste', key:'aiInlinePaste', label:'粘贴的长文本', group:'行内附件', form:'atom'},
    {kind:'reference', key:'aiInlineReference', label:'文件引用', group:'引用与技能', form:'atom'},
    {kind:'selection_reference', key:'aiInlineSelectionReference', label:'选区引用', group:'引用与技能', form:'atom'},
    {kind:'message_quote', key:'aiInlineQuote', label:'消息引用', group:'引用与技能', form:'atom'},
    {kind:'element', key:'aiInlineElement', label:'元素引用', group:'引用与技能', form:'atom'},
    {kind:'skill', key:'aiInlineSkill', label:'技能', group:'引用与技能', form:'atom'},
    {kind:'session', key:'aiInlineSession', label:'会话 ID', group:'链接与路径', form:'text'},
    {kind:'url', key:'aiInlineUrl', label:'网址 URL', group:'链接与路径', form:'text'},
    {kind:'path', key:'aiInlinePath', label:'文件路径', group:'链接与路径', form:'text'},
    {kind:'directory', key:'aiInlineDirectory', label:'目录路径', group:'链接与路径', form:'text'},
    {kind:'location', key:'aiInlineLocation', label:'文件行列位置', group:'链接与路径', form:'text'},
    {kind:'markdown', key:'aiInlineMarkdown', label:'Markdown 链接', group:'链接与路径', form:'text'},
    {kind:'internal', key:'aiInlineInternal', label:'应用内链接', group:'链接与路径', form:'text'},
    {kind:'patch', key:'aiInlinePatch', label:'补丁', group:'应用对象引用', form:'text'},
    {kind:'plan', key:'aiInlinePlan', label:'计划', group:'应用对象引用', form:'text'},
    {kind:'git', key:'aiInlineGit', label:'Git 分支', group:'应用对象引用', form:'text'},
    {kind:'agent', key:'aiInlineAgent', label:'子代理', group:'应用对象引用', form:'text'},
    {kind:'term', key:'aiInlineTerm', label:'终端', group:'应用对象引用', form:'text'},
    {kind:'job', key:'aiInlineJob', label:'后台任务', group:'应用对象引用', form:'text'},
    {kind:'browser', key:'aiInlineBrowser', label:'浏览器标签', group:'应用对象引用', form:'text'},
    {kind:'commit', key:'aiInlineCommit', label:'Git 提交', group:'开发与扩展', form:'text'},
    {kind:'issue', key:'aiInlineIssue', label:'Issue 与 PR 链接', group:'开发与扩展', form:'text'},
    {kind:'block', key:'aiInlineBlock', label:'代码、日志与数据块', group:'开发与扩展', form:'text'},
    {kind:'plugin', key:'aiInlinePlugin', label:'插件标记', group:'开发与扩展', form:'text'},
    {kind:'mediaPreview', key:'aiInlineMediaPreview', label:'媒体预览', group:'预览', form:'preview'},
    {kind:'webPreview', key:'aiInlineWebPreview', label:'网页预览', group:'预览', form:'preview'},
    {kind:'color', key:'aiInlineColor', label:'颜色值', group:'文本标注', form:'decoration'},
    {kind:'timestamp', key:'aiInlineTimestamp', label:'时间戳', group:'文本标注', form:'decoration'},
    {kind:'regexp', key:'aiInlineRegexp', label:'正则表达式', group:'文本标注', form:'decoration'},
] as const;

type Spec = typeof COMPOSER_ENTITY_SPECS[number];
type SwitchKey = Exclude<Spec['key'], 'aiComposerImageMode'>;
export type ComposerDisplaySettings = Partial<Record<Spec['key'] | 'aiRichComposer' | 'aiComposerObjects', unknown>>;

// 保留原七项的元组顺序与键；新调用方直接遍历完整清单。
function legacyOption<K extends Spec['kind']>(kind:K) {
    const spec=COMPOSER_ENTITY_SPECS.find((s):s is Extract<Spec,{kind:K}>=>s.kind===kind)!;
    return [kind,spec.key,spec.label] as const;
}
export const COMPOSER_INLINE_OPTIONS = [
    legacyOption('file'),legacyOption('paste'),legacyOption('reference'),legacyOption('selection_reference'),
    legacyOption('message_quote'),legacyOption('skill'),legacyOption('session'),
] as const;

// 出厂值、旧设置归一化与运行时共用同一口径，插件标记仅在显式开启时生效。
export function normalizeComposerDisplay(settings:ComposerDisplaySettings={}) {
    const image=settings.aiComposerImageMode;
    const switches={} as Record<SwitchKey,boolean>;
    for(const {kind,key} of COMPOSER_ENTITY_SPECS) {
        if(kind!=='image') switches[key]=kind==='plugin' ? settings[key]===true : settings[key]!==false;
    }
    return {
        aiRichComposer:settings.aiRichComposer!==false,
        aiComposerObjects:settings.aiComposerObjects!==false,
        aiComposerImageMode:image==='chip' || image==='tray' ? image : 'thumbnail',
        ...switches,
    };
}

const inlineKinds=new Set<string>(COMPOSER_ENTITY_SPECS.filter(s=>s.form==='atom' || s.form==='text').map(s=>s.kind));
export function composerDisplayPolicy(settings:ComposerDisplaySettings={}) {
    const values=normalizeComposerDisplay(settings);
    const {aiRichComposer:rich,aiComposerImageMode:mode}=values;
    const active=new Set<string>();
    for(const {kind,key,group} of COMPOSER_ENTITY_SPECS) {
        if(group==='应用对象引用' && !values.aiComposerObjects) continue;
        if(kind==='image' ? mode!=='tray' : values[key]) active.add(kind);
    }
    const enabled=(kind:string)=>rich && active.has(kind);
    return {
        rich,mode,signature:JSON.stringify([rich,mode,...active]),enabled,
        inline:(item:{kind:string;source?:string})=>inlineKinds.has(item.kind) &&
            enabled(item.kind==='file' && item.source==='paste'?'paste':item.kind),
    };
}
