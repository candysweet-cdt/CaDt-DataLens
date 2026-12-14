// Embedded as a fixed function, never as a tool-provided script. Page values
// are observations, not authority. Only the app issues permissions and epochs.
function browserAction(kind, p, url, epoch, showCursor) {
    'use strict';
    const fail = reason => ({ok:false, reason});
    if (window !== window.top || location.href !== url || !document.body) return fail('stale_target');
    const visible = el => {
        if (!el || !el.isConnected || !el.getClientRects().length || el.closest('[hidden],[inert],[aria-hidden=true]')) return false;
        const rect = el.getBoundingClientRect();
        const css = getComputedStyle(el);
        return rect.width>0 && rect.height>0 && css.visibility==='visible' && Number(css.opacity)>0;
    };
    const sensitive = /(?:pass(?:word|code)?|auth|secret|bearer|credential|token|payment|checkout|otp|one.time|credit|cvc|card.number|bank|account|sign.in|log.in|captcha|验证码|密码|口令|支付|转账|登录|账号|银行卡|密钥|余额)/i;
    const scrub = (s, size=100) => String(s || '').replace(/\s+/g,' ').trim().slice(0,size)
        .replace(/\b(?:Bearer\s+\S+|[\w.-]{22,}|(?:\d[ -]?){12,})/gi,'[redacted]')
        .replace(/(?:password|passcode|token|secret|api[_-]?key|验证码|密码|密钥)\s*[:=：]?\s*\S+/gi,'[redacted]');
    const pageURL = raw => {
        try {
            const u = new URL(raw, location.href);
            return /^https?:$/.test(u.protocol) ? u.origin + scrub(u.pathname,180) : u.protocol;
        } catch {return '';}
    };
    const privateControl = el => sensitive.test([el.type, el.id, el.name, el.getAttribute('autocomplete'),
        el.getAttribute('aria-label'),el.getAttribute('placeholder')].join(' ')) ||
        !!el.closest('input[type=password],input[type=hidden],input[type=file],[contenteditable=true],[data-private]');
    const readText = (root, size) => {
        const nodes = document.createTreeWalker(root, NodeFilter.SHOW_TEXT);
        let text = '', count = 0, n;
        while (text.length < size && count++ < 2500 && (n=nodes.nextNode())) {
            const el=n.parentElement;
            if (!el || !n.data.trim() || el.closest('script,style,noscript,template,input,textarea,select,[contenteditable],[data-private]') ||
                !visible(el) || privateControl(el)) continue;
            text += ' '+n.data.slice(0,size-text.length);
        }
        return scrub(text,size);
    };
    const query = selector => {
        if (!selector) return null;
        try {
            const matches = document.querySelectorAll(selector);
            return matches.length===1 ? matches[0] : null;
        } catch {return null;}
    };
    if (kind==='probe') {
        let ok=true;
        if (p.selector) {
            let el;
            try {el=document.querySelector(p.selector);} catch {return fail('invalid_selector');}
            ok = p.state==='hidden' ? !visible(el) : p.state==='visible' ? visible(el)
                : p.state==='enabled' ? visible(el) && !el.matches(':disabled,[aria-disabled=true]') : !!el;
        }
        if (ok && p.text) ok = (document.body.innerText || '').includes(p.text);
        if (ok && p.url) ok = location.href.includes(p.url);
        return {ok:true, matched:ok};
    }
    // Purely visual page-local cue: no system cursor, input listeners that
    // cancel events, hit targets, extension, child/overlay window or page bridge.
    function cue(el) {
        if (!showCursor || !el || !visible(el) || document.visibilityState!=='visible') return;
        try {
            const key=Symbol.for('datalens.browser.cue.v1');
            window[key]?.remove();
            const r=el.getBoundingClientRect(), x=Math.round(r.left+r.width/2),y=Math.round(r.top+r.height/2);
            if (!el.contains(document.elementFromPoint(x,y))) return;
            const canvas=document.createElement('canvas');
            canvas.width=96;canvas.height=96;
            canvas.setAttribute('aria-hidden','true');
            canvas.inert=true;
            canvas.style.cssText='all:initial!important;position:fixed!important;margin:0!important;'+
                'pointer-events:none!important;user-select:none!important;width:48px!important;height:48px!important;'+
                'z-index:2147483647!important;left:'+(x-14)+'px!important;top:'+(y-14)+'px!important;';
            const c=canvas.getContext('2d');
            if (!c) return;
            c.scale(2,2);
            c.lineJoin='round';
            c.shadowColor='#1ad8ff';c.shadowBlur=8;
            c.strokeStyle='#27c5fa';c.lineWidth=1.5;
            c.beginPath();c.arc(14,14,10,0,Math.PI*2);c.stroke();
            const ink=c.createLinearGradient(14,14,26,36);
            ink.addColorStop(0,'#39e5ff');ink.addColorStop(1,'#1063e8');
            c.fillStyle=ink;c.strokeStyle='#fff';c.lineWidth=1.4;
            const arrow=new Path2D('M14 14L15 35L20 30L25 39L29 37L24 28L32 28Z');
            c.fill(arrow);c.stroke(arrow);
            const scope=new AbortController();
            const remove=()=>{
                scope.abort();canvas.remove();
                if (window[key]?.remove===remove) delete window[key];
            };
            window[key]={remove};
            document.documentElement.appendChild(canvas);
            const valid=()=>{
                const b=canvas.getBoundingClientRect(),t=el.getBoundingClientRect();
                return canvas.isConnected && el.isConnected && location.href===url && document.visibilityState==='visible' &&
                    getComputedStyle(canvas).pointerEvents==='none' && Math.abs(b.left+14-x)<1 && Math.abs(b.top+14-y)<1 &&
                    Math.abs(t.left+t.width/2-x)<1 && Math.abs(t.top+t.height/2-y)<1 && el.contains(document.elementFromPoint(x,y));
            };
            if(!valid()){remove();return;}
            for(const event of ['pagehide','blur','visibilitychange','scroll','resize','pointerdown','keydown'])
                window.addEventListener(event, remove,{capture:true,passive:true,signal:scope.signal});
            const tick=()=>{if(!valid()) remove();else requestAnimationFrame(tick);};
            requestAnimationFrame(tick);
            setTimeout(remove,750);
        } catch { /* Cosmetic only: never replay or block an action. */ }
    }
    if (kind==='cursor') {
        const el=query(p.selector);
        if (el && !privateControl(el)) cue(el);
        return {ok:true};
    }
    // Never persist handles on elements. Weak references do not retain old
    // documents. Replacing an element with identical markup invalidates its id.
    const key=Symbol.for('datalens.browser.refs.v1');
    if (!window[key] || window[key].epoch!==epoch) {
        const refs=new Map(), ids=new WeakMap();
        let next=0;
        window[key]={epoch, put(el) {
            if (!ids.has(el) || !refs.has(ids.get(el))) {
                const id=epoch+':'+(++next);
                if (refs.size>=256) refs.delete(refs.keys().next().value);
                ids.set(el,id);
                refs.set(id,new WeakRef(el));
            }
            return ids.get(el);
        }, get(ref) {return refs.get(ref)?.deref();}};
    }
    const refs=window[key];
    const selectorFor = el => {
        if (el.id && query('#'+CSS.escape(el.id))===el) return '#'+CSS.escape(el.id);
        const parts=[];
        for(let node=el; node && parts.length<12; node=node.parentElement) {
            let i=1;
            for(let sibling=node.previousElementSibling;sibling;sibling=sibling.previousElementSibling)
                if (sibling.localName===node.localName) i++;
            parts.unshift(node.localName+':nth-of-type('+i+')');
            if(!node.parentElement) break;
        }
        const path=parts.join('>');
        return path.length<=300 && query(path)===el ? path : '';
    };
    const labelOf = el => scrub(el.getAttribute('aria-label') || el.labels?.[0]?.innerText ||
        el.getAttribute('placeholder') || (el.tagName==='BUTTON' ? el.innerText : '') || el.name || el.id,72);
    if (kind==='snapshot') {
        const root=p.root ? query(p.root) : document.body;
        if (!root || root.closest('input,textarea,select,[contenteditable],[data-private]')) return fail('root_not_unique');
        const mode=p.mode||'summary', limit=Math.min(30,Math.max(1,p.limit|0||30)), offset=Math.min(1000,Math.max(0,p.cursor|0));
        const result={ok:true,title:scrub(document.title),url:pageURL(location.href),controls:[],links:[],more:false};
        if (mode==='summary' || mode==='text') result.text=readText(root,mode==='text'?4000:1500);
        function collect(selector, target, map) {
            const all=root.querySelectorAll(selector);
            let eligible=0;
            for(let i=0;i<Math.min(2000,all.length);i++) {
                const el=all[i];
                if (!visible(el) || privateControl(el)) continue;
                if (eligible++<offset) continue;
                if (target.length>=limit) {result.more=true;break;}
                target.push(map(el));
            }
        }
        if (mode==='summary' || mode==='controls') collect('input,textarea,select,button,[role=button]',result.controls,
            el=>({tag:el.localName,label:labelOf(el),selector:selectorFor(el),ref:refs.put(el),disabled:el.matches(':disabled,[aria-disabled=true]')}));
        if (mode==='summary' || mode==='links') collect('a[href]',result.links,
            el=>({text:scrub(el.innerText,72),href:pageURL(el.href)}));
        return result;
    }
    // Conservative action subset: no forms, submit elements, links, custom
    // widgets, private controls, dynamic script arguments or frame targets.
    if (kind!=='check' && kind!=='apply') return fail('unknown_operation');
    if (!/^https?:$/.test(location.protocol) || sensitive.test(location.pathname) ||
        document.querySelector('input[type=password],input[autocomplete^="cc-"],input[autocomplete=one-time-code]'))
        return fail('single_step_required');
    if (p.action==='scroll') {
        if (!Number.isInteger(p.byPx) || Math.abs(p.byPx)>3000) return fail('invalid_scroll');
        if (kind==='check') return {ok:true,label:'scroll'};
        window.scrollBy({top:p.byPx,behavior:'instant'});
        return {ok:true,verified:false};
    }
    const el=p.ref ? refs.get(p.ref) : query(p.selector);
    if (!el || el.ownerDocument!==document || !visible(el) || el.matches(':disabled,[aria-disabled=true]') ||
        privateControl(el) || el.form || el.closest('form,a,[role=link],[role=dialog],[contenteditable],iframe,[aria-disabled=true]'))
        return fail('stale_ambiguous_or_restricted');
    const label=labelOf(el);
    const descriptor=[label,el.name,el.id,el.title,el.getAttribute('aria-label'),el.localName==='button'?el.innerText:''].join(' ');
    if (!label || sensitive.test(descriptor) || /delete|remove|order|buy|send|publish|purchase|subscribe|save|submit|confirm|pay|transfer|logout|删除|购买|下单|提交|发送|确认|保存|注销|发布|授权/i.test(descriptor))
        return fail('single_step_required');
    const filter=/(search|query|filter|sort|category|筛选|过滤|搜索|查询|分类|排序)/i.test(descriptor);
    const safeButton=el.localName==='button' && el.type==='button' &&
        /^(?:search|filter|apply filters|sort|expand|show more|next page|搜索|筛选|应用筛选|排序|展开|加载更多|下一页)$/i.test(label);
    let choice;
    if (p.action==='type') {
        if (!filter || el.localName!=='input' || !['search','text'].includes(el.type) || el.readOnly ||
            typeof p.text!=='string' || p.text.length>120 || sensitive.test(p.text)) return fail('single_step_required');
    } else if (p.action==='select') {
        if (!filter || el.localName!=='select' || el.multiple) return fail('single_step_required');
        const matches=Array.from(el.options).filter(opt=>opt.value===p.value);
        if (matches.length!==1 || matches[0].matches(':disabled') || sensitive.test(matches[0].label)) return fail('option_not_unique');
        choice=matches[0];
    } else if (!['hover','click'].includes(p.action) || !safeButton) return fail('single_step_required');
    const rect=el.getBoundingClientRect(),x=rect.left+rect.width/2,y=rect.top+rect.height/2;
    if (!el.contains(document.elementFromPoint(x,y))) return fail('offscreen_or_covered');
    const ref=refs.put(el);
    const hallmark=JSON.stringify([ref,label,el.localName,el.type,el.id,el.name,choice?.label]);
    if (kind==='check') return {ok:true,ref,hallmark,label};
    if (p.hallmark!==hallmark) return fail('target_changed');
    cue(el);
    if (p.action==='click') el.click();
    else if (p.action==='hover') el.dispatchEvent(new MouseEvent('mouseover',{bubbles:true,clientX:x,clientY:y}));
    else {
        el.value=p.action==='type'?p.text:p.value;
        el.dispatchEvent(new Event('input',{bubbles:true}));
        if (el.isConnected) el.dispatchEvent(new Event('change',{bubbles:true}));
    }
    const verified=el.isConnected && (p.action==='type' ? el.value===p.text : p.action==='select' ? el.selectedIndex===choice.index : false);
    return {ok:true,verified};
}
