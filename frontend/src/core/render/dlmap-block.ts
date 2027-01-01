// @ts-check
// 独立的只读块策略。仅重建允许的元素，不复制样式、链接或事件。
// 禁止任意 HTML 进入网页解析器或聊天扩展。
import hljs from './view-highlight.ts'
import MarkdownIt from 'markdown-it'
import {el} from '../dom.ts'
import {renderMermaidToSvg} from './mermaid-render.ts'
const markdown=new MarkdownIt({html:false,linkify:false}).disable(['link','image','autolink'])
const tags=new Set('p br div span strong b em i small code pre blockquote h1 h2 h3 h4 table thead tbody tr td th ul ol li hr s'.split(' '))
const svgTags=new Set('svg g path rect line text tspan circle ellipse polyline polygon title desc'.split(' '))
const attrs=new Set('viewBox width height x y x1 x2 y1 y2 cx cy r rx ry d points fill stroke stroke-width text-anchor font-size transform dy'.split(' '))
function staticBlock(text:string,svg:boolean){
    if(/<!|<\?|\b(?:href|src|style|on\w+)\s*=|url\s*\(/i.test(text))throw Error('含不支持的指令或资源')
    const xml=new DOMParser().parseFromString(svg?text:'<div>'+text+'</div>','application/xml')
    if(xml.querySelector('parsererror')||xml.querySelectorAll('*').length>600)throw Error('结构无效或过大')
    function rebuild(n:Element,depth:number):Element{
        if(depth>20||!(svg?svgTags:tags).has(n.tagName))throw Error('未允许的标签 '+n.tagName)
        const out=svg?document.createElementNS('http://www.w3.org/2000/svg',n.tagName):el(n.tagName)
        for(const a of n.attributes){
            if(svg&&attrs.has(a.name)&&/^[\w., +#()%-]+$/.test(a.value)&&!a.value.includes('%25'))
                out.setAttribute(a.name,a.value)
        }
        for(const child of n.childNodes){
            if(child.nodeType===1)out.append(rebuild(child as Element,depth+1))
            if(child.nodeType===3)out.append(child.textContent||'')
        }
        return out
    }
    return rebuild(xml.documentElement,0)
}
export function dlmapCode(path:string,text:string){
    const pre=el('pre','hljs',text)
    const language=path.split('.').at(-1)?.toLowerCase()||''
    if(text.length<=16000&&hljs.getLanguage(language)){
        try{pre.innerHTML=hljs.highlight(text,{language,ignoreIllegals:true}).value}
        catch(e){console.warn('摘录高亮失败',e)}
    }
    return pre
}
export function dlmapBlock(block:Record<string,any>){
    const box=el('section','dm-block')
    if(block.type==='note'){box.append(el('blockquote','',block.text));return box}
    const original=el('details')
    original.append(el('summary','','原文'),el('pre','',block.text||JSON.stringify(block.spec,null,2)))
    if(block.alt)box.append(el('p','',block.alt))
    try{
        if(block.type==='markdown'){
            // 无链接、图片、HTML、第三方插件。只允许 markdown-it 内置排版。
            const content=el('div')
            content.innerHTML=markdown.render(block.text)
            box.append(content)
            return box
        }
        if(block.type==='svg'||block.type==='html')box.append(staticBlock(block.text,block.type==='svg'))
        if(block.type==='mermaid'){
            const lines=block.text.trim().split(/\r?\n/)
            if(lines.length>32||lines[0]!=='sequenceDiagram'||lines.slice(1).some((line:string)=>
                !/^\s*[\w\u4e00-\u9fff]{1,32}\s*--?>>\s*[\w\u4e00-\u9fff]{1,32}\s*:\s*[\w \u4e00-\u9fff，。()]{1,100}$/.test(line)))
                throw Error('仅显示静态时序图')
            const target=el('div')
            box.append(target)
            const root=target.attachShadow({mode:'closed'})
            void renderMermaidToSvg(block.text,'',false).then(svg=>{
                if(!target.isConnected)return
                if(/<(?:script|foreignObject|image|a\b)|\bon\w+=|@import|url\(\s*[^#]/i.test(svg))throw Error('图解降级为文字')
                root.innerHTML=svg
            }).catch(e=>root.textContent=String(e))
        }
    }catch(e){box.append(el('small','',String(e)))}
    box.append(original)
    return box
}
