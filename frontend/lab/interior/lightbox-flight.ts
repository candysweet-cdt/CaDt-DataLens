// An image's viewport geometry, including object-fit letterboxing and ancestor clipping.
// Keep the actual viewer out of the animation; the viewport-level clone is never clipped by its frame.
type Rect = {left:number;top:number;width:number;height:number};
export type PhotoGeometry = {image:Rect;clip:Rect;radius:number};
type Bounds = {width:number;height:number;left:number;top:number};

const cut = /^(hidden|clip|auto|scroll)$/;
const mix=(a:number,b:number,t:number)=>a+(b-a)*t;
const tween=(a:Rect,b:Rect,t:number):Rect=>({
    left:mix(a.left,b.left,t),top:mix(a.top,b.top,t),width:mix(a.width,b.width,t),height:mix(a.height,b.height,t),
});

function position(value:string, delta:number):number {
    if(value==='left'||value==='top')return 0;
    if(value==='right'||value==='bottom')return delta;
    if(value.endsWith('%'))return delta*parseFloat(value)/100;
    if(value.endsWith('px'))return parseFloat(value);
    return delta/2;
}

export function photoGeometry(img:HTMLImageElement, stop?:HTMLElement):PhotoGeometry|null {
    if(!img.isConnected||!img.getClientRects().length)return null;
    const bounds=img.getBoundingClientRect(),style=getComputedStyle(img);
    if(!bounds.width||!bounds.height||style.visibility==='hidden')return null;
    const w=img.naturalWidth||1000,h=img.naturalHeight||600;
    const fit=style.objectFit;
    const scale=fit==='cover'? Math.max(bounds.width/w,bounds.height/h) :
        fit==='scale-down'? Math.min(1,bounds.width/w,bounds.height/h) : Math.min(bounds.width/w,bounds.height/h);
    const width=fit==='fill'?bounds.width : fit==='none'?w : w*scale;
    const height=fit==='fill'?bounds.height : fit==='none'?h : h*scale;
    const [x,y]=style.objectPosition.split(/\s+/);
    const image={left:bounds.left+position(x,bounds.width-width),top:bounds.top+position(y,bounds.height-height),width,height};
    let l=Math.max(0,bounds.left,image.left),r=Math.min(innerWidth,bounds.right,image.left+image.width);
    let t=Math.max(0,bounds.top,image.top),b=Math.min(innerHeight,bounds.bottom,image.top+image.height);
    let radius=parseFloat(style.borderTopLeftRadius)||0;
    for(let node=img.parentElement;node;node=node.parentElement) {
        const s=getComputedStyle(node);
        if(cut.test(s.overflowX)||cut.test(s.overflowY)) {
            const p=node.getBoundingClientRect(), x=p.left+node.clientLeft,y=p.top+node.clientTop;
            if(cut.test(s.overflowX)){l=Math.max(l,x);r=Math.min(r,x+node.clientWidth)}
            if(cut.test(s.overflowY)){t=Math.max(t,y);b=Math.min(b,y+node.clientHeight)}
            radius=Math.max(radius,parseFloat(s.borderTopLeftRadius)||0);
        }
        if(node===stop)break;
    }
    if(r-l<2||b-t<2)return null;
    return {image,clip:{left:l,top:t,width:r-l,height:b-t},radius};
}

export function blendGeometry(a:PhotoGeometry,b:PhotoGeometry,t:number):PhotoGeometry {
    return {image:tween(a.image,b.image,t),clip:tween(a.clip,b.clip,t),radius:mix(a.radius,b.radius,t)};
}

export function photoMask(g:PhotoGeometry,b:Bounds):string {
    const r=g.clip;
    return 'inset('+(r.top-b.top)+'px '+(b.width-r.left+b.left-r.width)+'px '+(b.height-r.top+b.top-r.height)+'px '+(r.left-b.left)+'px round '+g.radius+'px)';
}

export function photoTransform(g:PhotoGeometry,b:Bounds,img:HTMLImageElement):string {
    const r=g.image;
    return 'translate3d('+(r.left-b.left)+'px,'+(r.top-b.top)+'px,0) scale('+(r.width/img.offsetWidth)+','+(r.height/img.offsetHeight)+')';
}

