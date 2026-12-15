import {test} from 'node:test';
import {readFileSync} from 'node:fs';
import {inBrowser} from '../../test/_helpers/ui-browser.ts';
test('Interior: 13 overlays and navigation examples',t=>{
 const css=['./shell.css','./navigation.css'].map(name=>readFileSync(new URL(name,import.meta.url),'utf8')).join('\n');
 inBrowser(t,['./lab/interior/navigation.ts'],async({navigation},check)=>{
 const host=document.createElement('div');host.className='fixture';host.style.width='264px'; document.body.append(host);
 const q=s=>host.querySelector(s),qa=s=>[...host.querySelectorAll(s)],key=(node,key,opts={})=>node.dispatchEvent(new KeyboardEvent('keydown',{bubbles:true,cancelable:true,key,...opts}));
 let ctrl=new AbortController();
 function load(id){ctrl.abort();host.replaceChildren();ctrl=new AbortController();navigation.find(d=>d.id===id).mount(host,{signal:ctrl.signal,reduced:()=>true,announce(){}});
 check(host.scrollWidth<=host.clientWidth+2,id+' initial width '+host.scrollWidth)}
 check(navigation.length===13,'inventory');
 for(const theme of ['light','dark']){
 document.documentElement.dataset.theme=theme;
 document.documentElement.dataset.reduced=String(theme==='dark');
 load('modal');const trigger=q('button');trigger.click();
 check(q('dialog').open&&document.activeElement.textContent==='取消','modal');
 const last=q('.nv-danger');last.focus();key(last,'Tab');check(document.activeElement===q('.nv-close'),'trap');
 q('dialog').dispatchEvent(new Event('cancel',{cancelable:true}));
 check(!q('dialog').open&&document.activeElement===trigger,'restore');trigger.click();q('.nv-danger').click();trigger.click();
 check(!q('dialog').open&&trigger.textContent==='移除示例筛选','restore filter');
 load('drawer');q('button').click();q('input').click();q('.nv-foot .primary').click();q('button').click();
 check(!q('input').checked,'drawer retains');q('input').click();q('.nv-close').click();q('button').click();check(!q('input').checked,'drawer cancels draft');
 load('command-palette');q('button').click();const field=q('input');field.value='导出';field.dispatchEvent(new Event('input'));
 check(qa('[role=option]').length===2,'palette filter');key(field,'ArrowDown');key(field,'Enter');check(q('.nv-caption').textContent.includes('导出筛选结果'),'palette enter');
 load('tooltip-group');q('button').focus();check(!q('.nv-tip').hidden,'tip');key(q('button'),'Escape');check(q('.nv-tip').hidden,'tip closed');
 load('popover');qa('.nv-anchor')[1].click();check(q('.nv-float').textContent.includes('纪安'),'card');key(document.activeElement,'Escape');check(document.activeElement===qa('.nv-anchor')[1],'restore popover');
 load('context-menu');key(q('button'),'F10',{shiftKey:true});check(!q('.nv-float').hidden,'context');key(document.activeElement,'ArrowDown');document.activeElement.click();
 check(q('.nv-caption').textContent.includes('标记为收藏'),'context selected');
 load('dropdown');q('button').click();key(document.activeElement,'End');document.activeElement.click();check(q('button').textContent.includes('按记录数'),'dropdown selected');
 load('tabs');key(q('button'),'ArrowRight');check(q('[aria-selected=true]').textContent==='变更','tabs');
 load('segmented-control');key(q('button'),'End');check(q('[aria-checked=true]').textContent==='季','segment');
 load('accordion');q('.nv-question').click();check(q('.nv-answer').inert,'collapsed');qa('.nv-question')[1].click();check(!qa('.nv-answer')[1].inert,'expanded');
 load('wizard-steps');q('select').selectedIndex=1;q('select').dispatchEvent(new Event('change'));q('.primary').click();q('.nv-foot button').click();check(q('select').selectedIndex===1,'wizard retaining');
 load('pagination');key(q('button'),'End');check(q('[aria-current=page]').textContent==='24','paging');
 load('tree-view');const dir=q('[role=treeitem]');dir.focus();key(dir,'ArrowRight');key(document.activeElement,'ArrowRight');key(document.activeElement,'ArrowRight');key(document.activeElement,'Enter');check(q('.nv-caption').textContent.includes('潮汐表.csv'),'tree navigation');
 }
 ctrl.abort();
 },css);
});
