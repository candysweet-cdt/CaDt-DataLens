// 图标签与宿主端口契约。真实的 OS 并发保存由 fileio 覆盖。
// 任务流复用隐私网关，通过替身校验模型不会得到工具或历史。
import test from 'node:test'
import assert from 'node:assert/strict'
import {readFileSync} from 'node:fs'
import {detectFormat} from '../../src/core/formats.ts'
import {dlmapStore,dlmapLocator,restoreDlmapPaths,dlmapSlug} from '../../src/core/dlmap/storage.ts'
import {createDocSave} from '../../src/editor/doc-save.ts'
import {createNavCapture} from '../../src/editor/nav-history.ts'
import {createDlmapTask} from '../../src/ai/session/ai-dlmap.ts'
import {parseDlmap} from '../../src/core/dlmap/document.ts'
import {dlmapChanges} from '../../src/core/dlmap/review.ts'
import {bindDlmapEvidence} from '../../src/editor/dlmap/dlmap-relocate.ts'
import {publishWorkspaceProfiles} from '../../src/core/workspace/workspace-profile-registry.ts'
import {dlmapFlowLine} from '../../src/editor/dlmap/dlmap-flow.ts'
import {inBrowser} from '../_helpers/ui-browser.ts'
test('项目逻辑图与文件树顶层行的箭头、图标和名称对齐',t=>{
    const css=['styles/app.css','editor/dlmap/dlmap.css'].map(path=>readFileSync(new URL('../../src/'+path,import.meta.url),'utf8')).join('\n')
    inBrowser(t,['./src/explorer/dlmap/dlmap-tree.ts'],async(api,check)=>{
        const host=api.dlmapTree({})('D:/ws','','')
        document.body.append(host)
        const row=document.querySelector<HTMLElement>('.sb-tree-row')!
        const head=host.querySelector('button')
        check(row.offsetHeight===head.offsetHeight,'行高一致')
        for(const part of ['.sb-chev','.sb-icon','.sb-name']){
            check(row.querySelector(part)!.getBoundingClientRect().left===head.querySelector(part).getBoundingClientRect().left,part)
        }
    },css,'<div class="sb-row sb-tree-row sb-dir"><span class="sb-chev"></span><span class="sb-icon"></span><span class="sb-name">临时文件</span></div>')
})
test('浏览器关联只写受检原件，移出后旧目标失效，管理操作拒绝影响打开的图',t=>{
    inBrowser(t,['./src/explorer/dlmap/dlmap-tree.ts','./src/core/dlmap/storage.ts'],async(api,check)=>{
        const workspace='D:/ws',shared='D:/elsewhere/shared.dlmap'
        let content=JSON.stringify(api.blankDlmap('图')),opened=false,count=0
        const operations:string[]=[]
        const backend={
            WorkspaceDataRoots:async()=>({workspaceDataRoot:workspace+'/.cadt',projectRoot:workspace,memberRoot:workspace,workspaceId:'',revision:0,location:'project',detached:false}),
            ShowOpenFileDialog:async()=>shared,
            WorkspaceMap:async(r:any)=>{
                if(r.action==='list')return ['managed.dlmap']
                if(r.action==='open')return {content,version:'v1:a'}
                check(r.version==='v1:a'&&r.name==='managed.dlmap','管理项版本与文件名')
                operations.push(r.action)
                return r.name
            },
            SaveFileChecked:async(path:string,text:string,eol:string,bom:boolean,enc:string,v:string)=>{
                check(path===shared&&v==='v1:open'&&eol==='lf'&&!bom&&enc==='utf-8','只写入指定原件')
                count++
                content=text
                throw Error('回执断开')
            },
            OpenFile:async()=>({content,version:'v1:new',eol:'lf'}),
        }
        const attach=api.dlmapTree({backend,readOnly:()=>false,openMap:async()=>{},findMapDoc:()=>opened})
        const host=attach(workspace,'','')
        document.body.append(host)
        const click=async(selector:string)=>{
            const item=host.querySelector(selector)
            check(item,selector)
            item.click()
            for(let i=0;i<60;i++)await Promise.resolve()
        }
        await click('.dm-tree>button')
        await click('[aria-label="打开并关联…"]')
        const target=await api.dlmapTarget(backend,workspace,shared)
        const saved=await target.save(content+'\n','v1:open')
        check(saved.reconciled&&count===1,'回执丢失只读回一次')
        await click('[aria-label="移出关联"]')
        let blocked=false
        try{await target.save(content,'v1:open')}catch{blocked=true}
        check(blocked&&count===1&&!operations.length,'移出关联不删除且撤销旧目标')
        opened=true
        await click('[aria-label="管理受管图"]')
        check(host.textContent.includes('关闭此图')&&!operations.length,'打开的图不允许改名或移走')
        await click('.dm-form button')
        opened=false
        await click('[aria-label="管理受管图"]')
        await click('.dm-form .dm-tools button:last-child')
        check(!operations.length,'首次点击不执行回收')
        await click('.dm-form .dm-tools button')
        check(operations.join()==='recycle','再次确认才提交')
    })
})
test('浏览器内缩放复用流程卡片，恢复固定位置和祖先，不读取文件',t=>{
    inBrowser(t,['./src/editor/dlmap/dlmap-view.ts','./src/core/dlmap/storage.ts'],async(api,check)=>{
        const m=api.blankDlmap('图')
        m.nodes.push({...m.nodes[0],id:'child',title:'子节点',parent:'topic'})
        m.edges.push({id:'entry',kind:'next',from:'topic',to:'child',basis:'inferred',refs:[],label:'进入',when:'验证'})
        m.routes.push({id:'flow',title:'流程示例',start:'topic',steps:['entry']})
        const doc:any={savedText:JSON.stringify(m),path:'D:/ws/.cadt/maps/a.dlmap'}
        api.mountDlmap(doc,{workspaceFolder:'D:/ws',settings:{}},()=>{})
        const pane=doc.pane
        document.body.append(pane)
        const click=(name:string)=>[...pane.querySelectorAll('button')].find(b=>b.textContent===name).click()
        click('流程示例')
        const node=pane.querySelector('.dm-flow .dm-card')
        check(node&&pane.querySelectorAll('[data-edge]').length===1,'分层回退应同步可读')
        click('+')
        check(node===pane.querySelector('.dm-flow .dm-card'),'缩放期间不应重建视图')
        const p=doc.mapPosition()
        doc.mapRestore({...p,positions:[['flow:child',[3,4]],['unknown',[1,2]],['topic',[Infinity,0]]],folded:['child','unknown']})
        check(doc.mapPosition().positions.length===1&&doc.mapPosition().folded.length===1,'仅接受有限的已知位置')
        doc.mapRestore({...p,selected:'removed',ancestors:['gone','child']})
        check(doc.mapPosition().selected==='child','回到最近存在的祖先')
        check(!doc.dirty,'本机布局不改图')
        doc.tabUnmount()
        pane.remove()
        check(!doc.mapRestore(p),'失效文档不接受回调')
    })
})
test('导读未挂载也保留待恢复坐标，滚动触发会话保存，卸载后不再调度',t=>{
    inBrowser(t,['./src/editor/dlmap/dlmap-view.ts','./src/core/dlmap/storage.ts'],async(api,check)=>{
        const m=api.blankDlmap('图')
        m.nodes[0].summary='说明'.repeat(220)
        const workspace='D:/ws'
        const doc:any={savedText:JSON.stringify(m),mapPending:{workspace,mapId:m.mapId,mode:'导读',selected:m.root,y:124}}
        let saves=0
        api.mountDlmap(doc,{workspaceFolder:workspace,settings:{},scheduleSessionSave(){saves++}},()=>{})
        const canvas=doc.pane.querySelector('.dm-canvas')
        check(doc.mapPosition().y===124,'布局前不得覆盖会话坐标')
        document.body.append(doc.pane)
        await new Promise<void>(resolve=>{
            const observer=new ResizeObserver(()=>{observer.disconnect();resolve()})
            observer.observe(canvas)
        })
        check(canvas.scrollTop===124,'挂载后滚回原段落')
        const before=saves
        canvas.scrollTop=202
        canvas.dispatchEvent(new Event('scroll'))
        check(saves>before&&doc.mapPosition().y===202&&!doc.dirty,'只记录阅读位置')
        canvas.scrollTop=230
        doc.mapDetach()
        doc.pane.remove()
        document.body.append(doc.pane)
        canvas.scrollTop=0
        doc.mapReattach()
        check(canvas.scrollTop===230,'整组布局重建后恢复最新坐标')
        doc.pane.hidden=true
        check(doc.mapPosition().y===230,'隐藏后保留最后可见位置')
        doc.tabUnmount()
        const final=saves
        doc.pane.hidden=false
        canvas.dispatchEvent(new Event('scroll'))
        check(saves===final,'卸载后无迟到保存')
    },'.dm-canvas{width:120px;height:64px;overflow:auto}')
})
test('浏览器自主建图只在明确确认后应用，格式错误限次返修并记录新证据',t=>{
    inBrowser(t,['./src/core/render/dlmap-review.ts','./src/core/dlmap/storage.ts'],async(api,check)=>{
        let calls=0,published=0
        const workspace='D:/review'
        const doc=api.blankDlmap('问题')
        Object.assign(doc.nodes[0],{basis:'source',refs:['proof']})
        doc.sources.push({id:'proof',root:'main',path:'a.ts',start:1,end:1})
        const host=document.createElement('section')
        document.body.append(host)
        const digest='sha256:'+'1'.repeat(64)
        const backend={
            WorkspaceDataRoots:async()=>({workspaceDataRoot:workspace+'/.cadt',projectRoot:workspace,memberRoot:workspace,workspaceId:'',revision:0,location:'project',detached:false}),
            WorkspaceMap:async(r:any)=>{
                if(r.action==='discover')return {files:['a.ts'],ranges:[{path:'a.ts',start:1,end:1}]}
                check(r.action==='excerpt','审阅阶段禁止写文件')
                return {text:'const x=1',digest}
            },
        }
        const stop=api.dlmapReview(host,{workspace,backend,current:()=>true,cancel:()=>{},prepare:async()=>({
            model:'test',run:async()=>++calls===1?'bad':'```dlmap\n'+JSON.stringify(doc)+'\n```',
        }),apply:async(m:any)=>{check(m.sources[0].digest===digest,'宿主记录摘要');published++}})
        host.querySelector('textarea')!.value='问题'
        const click=async(name:string)=>{
            const btn=[...host.querySelectorAll('button')].find(b=>b.textContent?.includes(name))
            check(btn,name+' '+host.querySelector('.dm-error')?.textContent)
            btn!.click()
            for(let i=0;i<200&&host.hasAttribute('aria-busy');i++)await Promise.resolve()
        }
        await click('自动检索源码')
        check(calls===0,'先预览再发送')
        await click('发送给 test')
        check(calls===2&&published===0,'返修不发布')
        await click('确认创建')
        check(published===1,'仅应用一次')
        stop()
    })
})
test('建图确认期间切换模型或改写问题，最后一次取证也不能发布过期候选',t=>{
    inBrowser(t,['./src/editor/dlmap/dlmap-studio.ts','./src/core/dlmap/storage.ts'],async(api,check)=>{
        const workspace='D:/review'
        const map=api.blankDlmap('问题')
        Object.assign(map.nodes[0],{basis:'source',refs:['proof']})
        map.sources.push({id:'proof',root:'main',path:'a.ts',start:1,end:1})
        for(const scenario of ['model','question','stable']){
            let current=true,writes=0,opened=0,confirming=false,reads=0
            const doc:any={mapWorkspace:workspace,dlmapStudio:workspace.toLowerCase(),mapRefresh(){}}
            const backend={
                WorkspaceDataRoots:async()=>({workspaceDataRoot:workspace+'/.cadt',projectRoot:workspace,memberRoot:workspace,
                    workspaceId:'',revision:0,location:'project',detached:false}),
                WorkspaceMap:async(r:any)=>{
                    if(r.action==='discover')return {files:['a.ts'],ranges:[{path:'a.ts',start:1,end:1}]}
                    if(r.action==='create'){writes++;return {ok:true,version:'v1:created'}}
                    check(r.action==='excerpt','只允许核对源码')
                    if(confirming)reads++
                    if(scenario==='model'&&reads===2)current=false
                    if(scenario==='question'&&reads===3){
                        const field=doc.pane.querySelector('textarea')
                        field.value='换个问题'
                        field.dispatchEvent(new Event('input',{bubbles:true}))
                    }
                    return {text:'const x=1',digest:'sha256:'+'1'.repeat(64)}
                },
            }
            const deps={workspaceFolder:workspace,els:{tabsHost:document.body},settings:{},backend,mapOpen:async()=>{opened++},
                aiPanel:{prepareDlmap:async()=>({model:'test',valid:()=>current,run:async()=>'```dlmap\n'+JSON.stringify(map)+'\n```'})}}
            api.mountDlmapStudio(doc,deps,()=>doc.tabUnmount())
            const click=async(label:string)=>{
                const button=[...doc.pane.querySelectorAll('button')].find(b=>b.textContent.includes(label))
                check(button,label)
                button.click()
                for(let i=0;i<200&&doc.pane.hasAttribute('aria-busy');i++)await Promise.resolve()
            }
            doc.pane.querySelector('textarea').value='原问题'
            await click('自动检索源码')
            await click('发送给 test')
            confirming=true
            await click('确认创建')
            if(scenario==='stable')check(writes===1&&opened===1,'有效确认只发布一次')
            else{
                check(writes===0&&opened===0,scenario+' 变更必须阻止写盘和打开')
                check(doc.pane.querySelector('.dm-error').textContent.includes(scenario==='model'?'模型':'变化'),'说明失效原因')
                doc.tabUnmount()
            }
            doc.pane.remove()
        }
    })
})
test('布线从卡片边缘出发，移动后保持正交，回环与平行边不重合',()=>{
    const a={x:60,y:60},b={x:500,y:150}
    const path=dlmapFlowLine(a,b,0,false)
    assert.equal(path.at(-1)?.x,b.x)
    assert.notDeepEqual(path,dlmapFlowLine(a,b,1,false))
    assert.notDeepEqual(path,dlmapFlowLine(a,{...b,x:480},0,false))
    for(const points of [path,dlmapFlowLine(b,a,0,false),dlmapFlowLine(a,a,0,true)]){
        assert.ok(points.length>=4)
        assert.notDeepEqual(points[0],points.at(-1))
        for(let i=1;i<points.length;i++)assert.ok(points[i-1].x===points[i].x||points[i-1].y===points[i].y)
    }
})
const raw=readFileSync(new URL('../../../docs/skills/dlmap/examples/compact.dlmap',import.meta.url),'utf8')
import {protectedWorkspaceDataPath} from '../../src/core/workspace/workspace-profile-path.ts'
const workspace='D:/project'
test('普通 AI 写入不可触碰受管图',()=>{
    for(const path of ['.cadt/maps','.cadt/MAPS/compact.dlmap'])assert.match(protectedWorkspaceDataPath(path),/逻辑图/)
    assert.equal(protectedWorkspaceDataPath('docs/map.dlmap'),'')
})
test('格式与外置单图分组跨迁移恢复，拒绝同名异图',async()=>{
    let root='C:/app/ws/.cadt',content=raw
    const backend={
        WorkspaceDataRoots:async()=>({workspaceDataRoot:root,projectRoot:workspace,workspaceId:'w',revision:1,memberRoot:workspace,location:'app',detached:false}),
        WorkspaceMap:async(r:any)=>{assert.equal(r.root,root);assert.equal(r.action,'open');return {content}},
    }
    const store=await dlmapStore(backend,workspace)
    const path=store.path('compact.dlmap')
    const format=detectFormat('compact.DLMAP','')
    assert.ok('id' in format)
    assert.equal(format.id,'dlmap')
    const loc=dlmapLocator({path,format,savedText:raw,mapPosition:()=>({route:'receipt'})},workspace)
    const sess={workspace,maps:{[path]:loc},groups:[{paths:[path],active:path}],current:path}
    root='D:/project/.cadt'
    const fresh=await restoreDlmapPaths(sess,backend)
    assert.equal(fresh.current,root+'/maps/compact.dlmap')
    assert.equal(fresh.groups[0].active,fresh.current)
    assert.equal(fresh.maps[fresh.current].view.route,'receipt')
    // 后台标签尚未挂载就再次保存会话，位置不能被空视图覆盖。
    const pending={workspace,mapId:loc!.mapId,route:'receipt',mode:'导读',y:426}
    const background={path:fresh.current,format,savedText:raw,mapPending:pending}
    const next=dlmapLocator(background,workspace)
    assert.deepEqual(next?.view,pending)
    assert.equal(dlmapLocator({...background,mapPosition:()=>({...pending,y:511})},workspace)?.view.y,511)
    assert.equal(dlmapLocator({...background,mapPending:{...pending,workspace:'D:/other'}},workspace)?.view,undefined)
    assert.equal(dlmapLocator({...background,mapPending:{...pending,mapId:'other'}},workspace)?.view,undefined)
    content=raw.replace('compact-archive','other')
    assert.deepEqual((await restoreDlmapPaths(sess,backend)).groups[0].paths,[])
    assert.notEqual(dlmapSlug('CON'),'CON.dlmap')
})
test('回执丢失只回读一次，版本冲突不重试写入',async()=>{
    const actions:string[]=[]
    let content=raw
    const store=await dlmapStore({
        WorkspaceDataRoots:async()=>({workspaceDataRoot:'D:/project/.cadt',projectRoot:workspace,workspaceId:'',revision:0,memberRoot:workspace,location:'project',detached:false}),
        WorkspaceMap:async({action}:any)=>{
            actions.push(action)
            if(action==='open')return {version:'v1:b',content,eol:'lf'}
            throw Error('回执不明')
        },
    },workspace,true)
    assert.equal((await store.publish('x.dlmap',raw,'v1:a')).reconciled,true)
    content=raw.replace('回读','改变')
    await assert.rejects(store.publish('x.dlmap',raw,'v1:a'))
    await assert.rejects(store.publish('x.dlmap',raw,''))
    assert.deepEqual(actions,['save','open','save','open'])
})
test('图标签仅显式保存编辑副本，自动保存、另存、只读均零写入',async()=>{
    let calls=0,locked=false
    const doc={dirty:true,path:'a.dlmap',mapReview:true,format:{id:'dlmap'},mapSave:()=>{calls++;return true}}
    const save=createDocSave({docs:[doc],file:doc,isDocReadOnly:()=>locked,flash:()=>{}} as any)
    assert.equal(await save.saveDoc(doc,{auto:true}),false)
    assert.equal(await save.saveDoc(doc,{saveAs:true}),false)
    locked=true
    await save.saveAll()
    assert.equal(calls,0)
    locked=false
    await save.saveAll()
    assert.equal(calls,1)
})
test('导航保留图的位置和重复步骤，不以行号还原图',async()=>{
    const pos={route:'receipt',step:2,selected:'verify',mode:'导读',detail:13}
    let restored
    const file={id:42,path:'x.dlmap',mapPosition:()=>pos,mapRestore:(p:any)=>{restored=p;return true}}
    const nav=createNavCapture({getFile:()=>file,getDocs:()=>[file],findDocByPath:()=>file,openPaths:async()=>{},openMap:async()=>{},selectLineInDoc:async()=>assert.fail()})
    assert.equal(await nav.navJumpToEntry(nav.navCaptureCursor()),true)
    assert.deepEqual(restored,pos)
})
test('五个使用者只更新一项时旧来源与其他四项不变',()=>{
    const m=parseDlmap(raw)
    const n=m.nodes.find(n=>n.id==='verify')!
    n.protectedFields=['title']
    m.edges[1].locked=true
    const source=m.sources.find(s=>s.id==='disk')
    const group={id:'rebind',reason:'回读变化',evidence:['disk-recheck'],ops:[
        {op:'addSource',value:{...source,id:'disk-recheck',start:647}},
        {op:'updateNode',id:'verify',changes:{refs:['disk-recheck','read','test']}},
        {op:'updateBlock',owner:'verify',id:'evidence',changes:{ref:'disk-recheck'}},
    ]}
    const change=(groups:any[])=>dlmapChanges(m,JSON.stringify({format:'dlmap-change',version:1,mapId:m.mapId,baseVersion:'v',groups}),'v','verify')
    const updated=change([group]).map
    assert.equal([...updated.nodes,...updated.edges].filter(o=>o.refs.includes('disk')).length,4)
    assert.deepEqual(updated.edges,m.edges)
    assert.deepEqual(updated.routes,m.routes)
    assert.throws(()=>change([group,{...group,id:'again'}]))
    assert.throws(()=>change([{...group,ops:[{op:'updateNode',id:'verify',changes:{title:'覆盖'}}]}]))
})
test('建图流不下发工具，取消和技能禁用都不能产生候选',async()=>{
    const session={id:'s',messages:[{content:'历史'}]}
    let disabled=false,id='',calls=0
    const task=createDlmapTask({session:()=>session,root:()=>workspace,allowed:()=>true,authorize:async()=>({ok:false}),config:()=>({model:'demo'}),
        skills:async()=>[{name:'dlmap',source:'builtin',content:'协议',disabled}],
        backend:{AISendChat:(key:string,cfg:any,messages:any[],tools:any[])=>{
            calls++;id=key;assert.deepEqual(tools,[]);assert.equal(messages.length,2)
            assert.ok(!JSON.stringify(messages).includes('历史'))
        }}})
    const prepared=await task.prepare(workspace)
    const abort=new AbortController()
    const pending=prepared.run('摘录',abort.signal)
    await Promise.resolve()
    assert.equal(calls,1)
    task.deliver('ai-chunk',{id,delta:'partial'})
    abort.abort()
    await assert.rejects(pending)
    assert.equal(task.deliver('ai-done',{id}),false)
    disabled=true
    await assert.rejects(task.prepare(workspace))
})
test('独立建图页按工作区复用，成员根显式选择，旧版本不能发送或写盘',t=>{
    inBrowser(t,['./src/explorer/dlmap/dlmap-tree.ts','./src/editor/dlmap/dlmap-studio.ts','./src/bridge/views/bridge-dlmap-studio.ts',
        './src/core/workspace/workspace-profile-registry.ts'],async(api,check)=>{
        const workspace='D:/main',docs:any[]=[],tabsHost=document.body
        const profile={id:'ws',major:'m',revision:3,roots:[{id:'m',alias:'app',path:workspace},{id:'api',alias:'服务',path:'E:/api'}]}
        api.publishWorkspaceProfiles([profile])
        let model=0,allowed=false,scanned=0,reads=0,revision=3,cancelled=0
        const backend={
            WorkspaceDataRoots:async()=>({workspaceDataRoot:workspace+'/.cadt',projectRoot:workspace,memberRoot:workspace,workspaceId:'ws',revision,location:'project',detached:false}),
            WorkspaceMap:async(r:any)=>{
                if(r.action==='list')return []
                check(allowed&&r.alias==='服务'&&r.revision===3&&r.workspaceId==='ws'&&r.rootId==='api','禁止主根回落和过期权限')
                if(r.action==='discover'){scanned++;return {files:['a.ts'],ranges:[{path:'a.ts',start:1,end:1}]}}
                check(r.action==='excerpt','确认前不允许写入')
                reads++
                return {text:'服务',digest:'sha256:'+'1'.repeat(64)}
            },
        }
        const deps={els:{tabsHost},backend,workspaceFolder:workspace,settings:{},aiPanel:{prepareDlmap:async()=>({
            model:'test',check:async()=>{if(!allowed)throw Error('未授权')},
            run:async(input:string,signal:AbortSignal)=>{
                model++
                check(input.includes('"root":"服务"'),'成员别名进入引用')
                return new Promise((_,reject)=>signal.addEventListener('abort',()=>{cancelled++;reject(Error('取消'))}))
            },
        })}}
        const activateDoc=(doc:any)=>{if(!doc.pane)api.mountDlmapStudio(doc,deps,()=>doc.tabUnmount())}
        const attach=api.dlmapTree({backend,openStudio:()=>api.openDlmapStudio({workspace,docs,addDocToFocusedGroup:()=>{},activateDoc}),readOnly:()=>false})
        const tree=attach(workspace,'','')
        tabsHost.append(tree)
        const click=async(name:string)=>{
            const button=[...document.querySelectorAll('button')].find(b=>b.textContent?.includes(name))
            check(button,'找不到 '+name)
            button!.click()
            for(let i=0;i<80;i++)await Promise.resolve()
        }
        await click('项目逻辑图')
        await click('让 AI 建图')
        const doc=docs[0],pane=doc.pane
        const question=pane.querySelector('textarea')
        question.value='服务如何提交'
        question.dispatchEvent(new Event('input',{bubbles:true}))
        await click('让 AI 建图')
        check(docs.length===1&&doc.path===null&&doc.mapReview&&question.value==='服务如何提交'&&!tree.querySelector('textarea'),'复用草稿')
        const root=pane.querySelector('select')
        root.value='服务'
        root.dispatchEvent(new Event('change'))
        await click('自动检索源码')
        check(!scanned&&!reads&&pane.innerText.includes('未授权'),'先核对目录权限')
        allowed=true
        await click('自动检索源码')
        check(scanned===1&&reads===1&&pane.textContent.includes('服务::a.ts')&&!model,'仅做本地预览')
        revision++
        await click('发送给 test')
        check(!model&&reads===1,'修订变化禁止发出')
        revision=3
        await click('自动检索源码')
        await click('发送给 test')
        await click('停止生成')
        check(cancelled===1&&!pane.querySelector('.dm-result')?.textContent&&question.value==='服务如何提交','停止后保留问题')
        await click('发送给 test')
        doc.tabUnmount()
        check(cancelled===2,'卸载立即终止本页请求')
        await click('自动检索源码')
        check(scanned===2,'关闭使任务失效')
    })
})
test('跨模型只能新开任务，切换期间的回包及旧审批不复用',async()=>{
    let model='before',allow=true,id=''
    const session={id:'s'}
    publishWorkspaceProfiles([{id:'ws',revision:2,name:'s',icon:'',color:'',major:'m',retiredAliases:[],
        roots:[{id:'m',path:workspace,alias:'app'},{id:'a',path:'E:/api',alias:'api'}]}])
    const task=createDlmapTask({session:()=>session,root:()=>workspace,allowed:()=>true,config:()=>({model}),
        authorize:async(ctx,name,path,opts)=>{
            assert.equal(opts.metadataOnly,true)
            assert.equal(path,'E:/api/src')
            return {ok:allow,path}
        },
        skills:async()=>[{name:'dlmap',source:'builtin',content:'协议'}],
        backend:{AISendChat:(key:string)=>{id=key}}})
    try{
        const a=await task.prepare(workspace)
        await a.check('api','src',true)
        allow=false
        await assert.rejects(a.check('api','src',true))
        await assert.rejects(a.check('other','src',true))
        const pending=a.run('a',new AbortController().signal)
        await Promise.resolve()
        model='after'
        task.deliver('ai-chunk',{id,delta:'late'})
        task.deliver('ai-done',{id})
        await assert.rejects(pending,/模型/)
        await assert.rejects(a.run('old',new AbortController().signal))
        const b=await task.prepare(workspace)
        assert.equal(b.model,model)
        const result=b.run('b',new AbortController().signal)
        await Promise.resolve()
        task.deliver('ai-chunk',{id,delta:'fresh'})
        task.deliver('ai-done',{id})
        assert.equal(await result,'fresh')
    }finally{publishWorkspaceProfiles([])}
})
test('跨文件重绑按当前项分离共享来源，保留标识与批注并拒绝锁定项',()=>{
    const m=parseDlmap(raw)
    const [source]=m.sources
    const [one,two]=m.nodes
    const note={id:'user_note',type:'note',text:'批注'}
    one.refs=two.refs=[source.id]
    one.blocks=[note,{id:'cited',type:'codeRef',ref:source.id}]
    const value={path:'renamed.ts',start:10,end:15,digest:'sha256:'+'1'.repeat(64)}
    one.locked=true
    assert.throws(()=>bindDlmapEvidence(m,one,source.id,value))
    one.locked=false
    one.blocks[1].locked=true
    assert.throws(()=>bindDlmapEvidence(m,one,source.id,value))
    one.blocks[1].locked=false
    bindDlmapEvidence(m,one,source.id,value)
    assert.equal(one.blocks[1].ref,one.refs[0])
    assert.equal(one.blocks[0],note)
    assert.equal(two.refs[0],source.id)
    assert.notEqual(one.refs[0],source.id)
    assert.notEqual(source.path,value.path)
    assert.equal(m.sources.at(-1)?.path,value.path)
    assert.equal(m.sources.at(-1)?.root,source.root)
})
test('成员源码在只读预览中标记原行，二次读取被替换时不显示错行',t=>{
    inBrowser(t,['./src/shell/workspace/workspace-file-preview.ts'],async(api,check)=>{
        const ref={workspaceId:'ws',rootId:'api',relativePath:'src/a.ts'}
        let text='\ufefffirst\r\nsecond\r\nthird'
        const preview=api.createWorkspaceFilePreview({
            WorkspacePreviewFile:async()=>({...ref,revision:2,byteCount:30,text}),
        },()=>{})
        const open=()=>preview(ref,2,'api::src/a.ts',{line:2,expected:'second\nthird',isCurrent:()=>true})
        await open()
        check(document.querySelector('mark')?.textContent==='second','CRLF 与 BOM 归一后定位')
        text='first\nsecond\nchanged'
        await open()
        check(document.body.textContent?.includes('源码已变化')&&!document.body.textContent?.includes('changed'),'整段不符时不暴露替换文件')
    })
})
test('跨文件确认前重新取证，同文多处仅列候选，变更后拒绝改绑',t=>{
    inBrowser(t,['./src/editor/dlmap/dlmap-relocate.ts'],async(api,check)=>{
        const host=document.createElement('div')
        document.body.append(host)
        const source={id:'old',root:'main',path:'before.ts',digest:'sha256:'+'a'.repeat(64),start:1,end:1}
        let applied=0,text='match'
        api.dlmapRelocation(host,source,'节点',async(action:string,path:string,r:any)=>{
            if(action==='locate')return {scanned:2,ranges:[{path:'new.ts',start:1,end:1},{path:'other.ts',start:1,end:1}]}
            check(r.alias==='main'&&path==='other.ts','只读手选目标')
            return {path,start:1,end:1,text,digest:source.digest}
        },()=>applied++)
        const click=async(name:string)=>{
            const button=[...host.querySelectorAll('button')].find(b=>b.textContent?.includes(name))
            check(button,'找不到 '+name)
            button!.click()
            for(let i=0;i<30;i++)await Promise.resolve()
        }
        await click('查找相同片段')
        check(host.textContent?.includes('2 个匹配')&&!applied,'仅列候选')
        await click('other.ts')
        check(!applied,'核对时不改变图')
        text='changed'
        await click('确认改绑')
        check(host.textContent?.includes('源码已变化')&&!applied,'不应用晚到的修改')
    })
})
