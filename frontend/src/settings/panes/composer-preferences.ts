// 输入框设置页：主窗口与独立设置窗口共用，修改走宿主 applySettings。
// 主开关关闭时保留子项且禁用；图片可单独选择是否渲染缩略图。
import {el} from '../../core/dom.ts';
import {createSelect,createSwitch,refreshSelect} from '../../core/ui/public.ts';
import {COMPOSER_ENTITY_SPECS,normalizeComposerDisplay,type ComposerDisplaySettings} from '../../core/ai-settings/composer-display.ts';

export function mountComposerPreferences(host:HTMLElement|null,get:()=>ComposerDisplaySettings,apply:()=>void) {
    if(!host) return ()=>{};
    const general=el('div','set-card');
    const groups=new Map<string,HTMLElement>();
    function row(card:HTMLElement,title:string,widget:HTMLElement,desc?:string) {
        const line=el('div','set-row'),main=el('div','set-main'),control=el('div','set-control');
        main.append(el('div','set-title',title));
        if(desc) main.append(el('div','set-desc',desc));
        control.append(widget);line.append(main,control);card.append(line);
    }
    const master=createSwitch({id:'ai-opt-rich-composer',attrs:{'aria-label':'启用富文本'}});
    row(general,'启用富文本',master.element,'关闭后只编辑纯文本，附件显示在输入框上方。');
    master.control.addEventListener('change',()=>{get().aiRichComposer=master.control.checked;apply();});
    const image=createSelect({id:'ai-opt-composer-image',title:'图片显示方式',options:[
        {value:'thumbnail',label:'行内缩略图'},{value:'chip',label:'行内单行胶囊'},{value:'tray',label:'上方附件栏'},
    ]});
    image.control.addEventListener('change',()=>{get().aiComposerImageMode=image.control.value;apply();});
    const objects=createSwitch({id:'ai-opt-composer-objects',attrs:{'aria-label':'启用应用对象引用'}});
    objects.control.addEventListener('change',()=>{get().aiComposerObjects=objects.control.checked;apply();});
    const switches=COMPOSER_ENTITY_SPECS.flatMap(({kind,key,label,group})=>{
        let card=groups.get(group);
        if(!card) {
            card=el('div','set-card');
            groups.set(group,card);
            if(group==='应用对象引用') row(card,'启用应用对象引用',objects.element);
        }
        if(kind==='image') {
            row(card,label,image.element);
            return [];
        }
        const id='ai-opt-inline-'+kind.replaceAll('_','-').replace(/[A-Z]/g,c=>'-'+c.toLowerCase());
        const sw=createSwitch({id,attrs:{'aria-label':label+'行内显示'}});
        row(card,label,sw.element,kind==='session'?'关闭后保留原始 ID。':undefined);
        sw.control.addEventListener('change',()=>{get()[key]=sw.control.checked;apply();});
        return [{key,control:sw.control,group}];
    });
    host.replaceChildren(el('div','set-group-title','输入框'),general,
        ...Array.from(groups,([title,card])=>[el('div','set-group-title',title),card]).flat());
    function refresh() {
        const settings=normalizeComposerDisplay(get());
        const rich=settings.aiRichComposer;
        master.control.checked=rich;
        for(const card of groups.values()) {
            card.inert=!rich;
            card.style.opacity=rich?'':'.55';
        }
        image.control.disabled=!rich;
        image.setValue(settings.aiComposerImageMode);refreshSelect(image.control);
        objects.control.checked=settings.aiComposerObjects;
        objects.control.disabled=!rich;
        for(const {key,control,group} of switches) {
            control.checked=settings[key];
            control.disabled=!rich || group==='应用对象引用' && !settings.aiComposerObjects;
        }
    }
    refresh();
    return refresh;
}
