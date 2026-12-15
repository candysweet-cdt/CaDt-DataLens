// From frontend: node --test lab/interior/data-check.mjs
import test from 'node:test';
import {readFileSync} from 'node:fs';
import {inBrowser} from '../../test/_helpers/ui-browser.ts';

const css=['shell.css','data.css'].map(x=>readFileSync(new URL(x,import.meta.url),'utf8')).join('\n');
for(const reduced of [false,true]) test('18 async, notice and data interactions · '+(reduced?'reduced / narrow / dark':'motion / desktop / light'),t=>{
    inBrowser(t,['./lab/interior/data.ts'],async({data},ok)=>{
        // Chromium's --dump-dom uses a short virtual-time deadline. Advance only the demo's timers.
        let offset=0,job=0;
        const queue=new Map();
        const native=performance.now.bind(performance);
        performance.now=()=>native()+offset;
        window.setTimeout=(fn,ms)=>{queue.set(++job,{at:offset+ms,fn});return job;};
        window.clearTimeout=key=>queue.delete(key);
        function advance(ms) {
            const end=offset+ms;
            for(;;) {
                const entry=[...queue].sort((a,b)=>a[1].at-b[1].at)[0];
                if(!entry||entry[1].at>end)break;
                queue.delete(entry[0]);offset=entry[1].at;entry[1].fn();
            }
            offset=end;
        }
        const motion=!!document.querySelector('#narrow');
        const parent=document.createElement('section');
        parent.style.width=motion?'256px':'560px';
        document.body.append(parent);
        document.documentElement.dataset.reduced=String(motion);document.documentElement.dataset.theme=motion?'dark':'light';
        const one=s=>parent.querySelector(s);
        const many=s=>Array.from(parent.querySelectorAll(s));
        const tap=s=>one(s).click();
        const key=(s,k)=>one(s).dispatchEvent(new KeyboardEvent('keydown',{key:k,bubbles:true,cancelable:true}));
        const name=s=>one(s).textContent;
        const run={
            'skeleton-swap'(){
                const before=one('.dt-query').offsetHeight;
                advance(150);ok(one('.dt-query').dataset.phase==='skeleton','skeleton visible');
                advance(1300);ok(one('.dt-query').offsetHeight===before,'height locked');
                tap('button:last-child');advance(90);ok(one('.dt-query').dataset.phase==='shown','fast response');
            },
            'progress-bar'(){
                ok(!one('.dt-track').hasAttribute('aria-valuenow'),'indeterminate');
                advance(1500);tap('button');const before=name('.dt-mono');advance(700);
                ok(name('.dt-mono')===before,'pause');tap('button');advance(4000);ok(name('.dt-mono')==='100%','done');
            },
            'load-more'(){
                tap('button:last-child');tap('.dt-more');advance(700);
                ok(name('.dt-more').includes('失败'),'failed load');
                for(let i=0;i<3;i++){tap('.dt-more');tap('.dt-more');advance(700);}
                ok(many('.dt-scroll > div').length===32,'no double load');
            },
            'streaming-text'(){
                advance(200);
                if(!motion)tap('button');
                ok(name('.dt-visible')===name('.dt-reserve'),'skip/motion');
            },
            'task-steps'(){
                tap('button');advance(2000);ok(many('[data-state=failed]').length===1,'step failure');
                tap('button');advance(3000);ok(many('[data-state=done]').length===4,'step recovery');
            },
            'live-activity'(){
                tap('.dt-actions button');advance(2500);ok(!one('.dt-capsule').hidden,'ready to dismiss');
                key('.dt-actions button','Escape');ok(one('.dt-capsule').hidden,'dismiss');
            },
            'collapsible-banner'(){
                tap('button');ok(one('.dt-fold').inert,'fold');tap('.dt-between button:last-child');
                tap('.dt-lab>button');ok(!one('.dt-banner').hidden&&!one('.dt-fold').inert,'restore');
            },
            'presence-avatars'(){
                tap('.dt-actions button');tap('.dt-actions button');tap('.dt-rail button');ok(!one('.dt-roster').hidden,'overflow');
                tap('.dt-actions button:last-child');ok(one('.dt-rail button').hidden,'leave');
            },
            'typing-indicator'(){
                tap('button');tap('button:nth-child(2)');ok(name('.dt-typing').includes('、'),'two typing');
                tap('button:last-child');ok(one('.dt-bubble').hidden&&name('.dt-msg').includes('已更新'),'send');
            },
            'new-items-pill'(){
                tap('.dt-actions button');ok(!one('.dt-feed button').hidden,'unread');tap('.dt-feed button');
                ok(document.activeElement===one('.dt-scroll'),'restore list focus');
            },
            'sortable-table'(){
                tap('tbody button');tap('th:nth-child(3) button');ok(name('tbody tr td:nth-child(2)')==='索引表','sorted');
                tap('th:nth-child(3) button');tap('th:nth-child(3) button');ok(one('tbody tr').classList.contains('dt-mark'),'mark retained');
            },
            'filter-grid'(){
                const height=one('.dt-grid').offsetHeight;
                key('button','ArrowRight');ok(many('.dt-card:not([hidden])').length===4&&height===one('.dt-grid').offsetHeight,'grid filter');
            },
            'value-flash'(){
                tap('button');ok(one('[data-trend=down]'),'decrease');tap('button:last-child');ok(one('[data-trend=up]'),'increase');
                advance(1200);ok(!one('[data-trend]'),'quiescence');
            },
            'poll-results'(){
                tap('button');tap('button:nth-child(2)');ok(many('[aria-pressed=true]').length===1&&name('.dt-label').includes('122'),'one vote');
                tap('.dt-between button');ok(!one('[aria-pressed=true]'),'reset vote');
            },
            'segment-meter'(){
                tap('button:last-child');ok(many('.dt-on').length===47&&one('[role=progressbar]').getAttribute('aria-valuenow')==='94','94%');
            },
            'spark-bars'(){
                key('.dt-bars','End');ok(name('.dt-label').startsWith('23:'),'last hour');
                key('.dt-bars','Escape');ok(name('.dt-label').includes('今日'),'summary');
            },
            'quota-ring'(){
                tap('button:last-child');ok(name('.dt-num')==='96%'&&name('.dt-gauge').includes('剩 4 GB'),'quota');
            },
            'heat-cells'(){
                key('button:last-child','Home');ok(one('button')===document.activeElement,'first day');
                key('button','ArrowRight');ok(many('button')[7]===document.activeElement,'next week');
            },
        };
        ok(data.length===18,'inventory');
        for (const demo of data) {
            const controller=new AbortController();
            demo.mount(parent,{signal:controller.signal,reduced:()=>motion,announce(){}});
            run[demo.id]();
            ok(one('.dt-lab').scrollWidth<=one('.dt-lab').clientWidth+1,demo.id+' does not overflow');
            controller.abort();ok(!queue.size,demo.id+' cancels scheduled work');
            parent.replaceChildren();
        }
    },css,reduced?'<div id="narrow"></div>':'');
});

