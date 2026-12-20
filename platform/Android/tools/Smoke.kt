package dev.candysweet.datalens.reader

/** Offline executable assertions exercise the same controller used by the launcher Activity. */
fun main() {
    var passed = 0
    fun test(name:String, fn:()->Unit) {fn(); println("PASS "+name); passed++}
    val a=Demo.topics[0]; val b=Demo.topics[1]
    test("incoming chunks appear in order") { val c=DemoController();repeat(4){c.step()};check(c.reader.value==Demo.snapshot(a,4)) }
    test("brief offline preserves last display, reconnect backfills exactly once") {
        val c=DemoController();repeat(4){c.step()};val old=c.reader.value;c.disconnect();repeat(12){c.step()}
        check(c.reader.value==old);c.reconnect();check(c.reader.value==Demo.snapshot(a,16));c.reconnect();check(c.reader.value==Demo.snapshot(a,16))
    }
    test("new selection rejects old in-flight delivery") {
        val c=DemoController();val stale=c.reader.ticket!!;c.select(b);val before=c.reader.value
        check(c.reader.event(stale,Demo.events(a,4,0).first())==Result.IGNORED);check(c.reader.value==before)
    }
    test("offline switch does not show another conversation") {
        val c=DemoController();c.disconnect();c.select(b);check(c.reader.value==null);c.reconnect();check(c.reader.value==Demo.snapshot(b,0))
    }
    test("duplicate event ignored") {
        val c=DemoController(4);val before=c.reader.value;check(c.reader.event(c.reader.ticket!!,Demo.events(a,4,0).first())==Result.IGNORED);check(c.reader.value==before)
    }
    test("sequence gap requires fresh snapshot; no partial tail stitched") {
        val c=DemoController();val k=c.reader.ticket!!;val events=Demo.events(a,8,0)
        check(c.reader.event(k,events.last())==Result.RESNAPSHOT);check(c.reader.event(k,events.first())==Result.RESNAPSHOT)
        check(c.reader.snapshot(k,Demo.snapshot(a,8)));check(c.reader.value==Demo.snapshot(a,8))
    }
    test("epoch or turn change requires refresh") {
        for(e in listOf(Demo.events(a,4,0).first().copy(epoch="other"),Demo.events(a,4,0).first().copy(turn="other"))) {
            val c=DemoController();check(c.reader.event(c.reader.ticket!!,e)==Result.RESNAPSHOT);check(c.reader.value==Demo.snapshot(a,0))
        }
    }
    test("reject cross-topic and descending snapshot") {
        val c=DemoController(8);val k=c.reader.ticket!!;check(!c.reader.snapshot(k,Demo.snapshot(b,20)));check(!c.reader.snapshot(k,Demo.snapshot(a,4)))
    }
    test("reject stale callbacks offline") {
        val c=DemoController();val k=c.reader.ticket!!;c.disconnect()
        check(!c.reader.snapshot(k,Demo.snapshot(a,8)));check(c.reader.event(k,Demo.events(a,4,0).first())==Result.IGNORED)
    }
    test("reject oversized payloads") {
        val c=DemoController();val k=c.reader.ticket!!;val s=c.reader.value!!
        check(!c.reader.snapshot(k,s.copy(cards=listOf(Card("x","user","x".repeat(12001))))))
        check(c.reader.event(k,Demo.events(a,4,0).first().copy(delta="x".repeat(4097)))==Result.RESNAPSHOT)
    }
    test("finish requires explicit final event; restart clears history") {
        val c=DemoController();repeat(36){c.step()};check(c.reader.value?.finished==false);repeat(4){c.step()};check(c.reader.value?.finished==true)
        c.restart();check(c.reader.value==Demo.snapshot(a,0))
    }
    test("wide landscape / narrow landscape / forced portrait routing") {
        check(windowMode(1024,680)==WindowMode.SPREAD);check(windowMode(610,420)==WindowMode.COMPACT)
        check(windowMode(600,600)==WindowMode.ROTATE);check(windowMode(610,840)==WindowMode.ROTATE)
    }

    test("workspace switch never changes other draft or transcript"){
        val s=Studio(FixtureStudio())
        s.draft(Draft("A 编辑"));check(s.send());s.draft(Draft("A 后续"))
        check(s.select("component"));s.draft(Draft("B 草稿"));repeat(20){s.pulse()}
        check(s.current.id=="component" && s.draft.text=="B 草稿")
        s.select("harbor");check(s.value?.phase==RunPhase.COMPLETE);check(s.draft.text=="A 后续")
        s.select("component");check(s.draft.text=="B 草稿")
    }
    test("only one send while busy, draft retained offline and no duplicated output"){
        val s=Studio(FixtureStudio())
        s.draft(Draft("原始消息"));check(s.send())
        s.draft(Draft("保留我"));check(!s.send());repeat(4){s.pulse()}
        val first=s.value;s.disconnect();repeat(30){s.pulse()}
        check(s.value==first);check(!s.send());check(s.draft.text=="保留我")
        s.reconnect();val restored=s.value;check(restored?.phase==RunPhase.COMPLETE)
        s.reconnect();check(s.value==restored)
        check(restored!!.bubbles.count{it.text=="原始消息"}==1)
    }
    test("stop targets only the old authorized current turn"){
        val s=Studio(FixtureStudio())
        s.draft(Draft("A 对话"));check(s.send());val old=s.target()!!
        check(s.select("component"));s.draft(Draft("B 对话"));check(s.send())
        check(!s.stop(old));check(s.value?.phase==RunPhase.STREAMING)
        val now=s.target()!!;check(s.stop(now));check(s.value?.phase==RunPhase.STOPPED)
        s.select("harbor");check(s.value?.phase==RunPhase.STREAMING)
    }
    test("approval stale scope, unknown action and repeat are rejected"){
        val s=Studio(FixtureStudio());s.select("component");s.draft(Draft("检查"));check(s.send());repeat(13){s.pulse()}
        val live=s.target()!!;check(live.card!=null);check(!s.respond(live,"remember_forever"))
        check(s.select("harbor"));check(!s.respond(live,"allow_once"));check(s.select("component"))
        check(s.respond(live,"deny"));check(!s.respond(live,"allow_once"));check(s.value?.card==null)
    }
    test("attachment only metadata, per-session and removable"){
        val s=Studio(FixtureStudio())
        s.draft(Draft("试验附件",listOf(Clip("test.txt",3))));s.select("trail");check(s.draft.clips.isEmpty())
        s.select("harbor");check(s.draft.clips==listOf(Clip("test.txt",3)));check(s.send())
        check(s.value!!.bubbles.any{it.clips.singleOrNull()?.name=="test.txt"})
    }
    test("create/search/edit stay inside fixture catalog"){
        val s=Studio(FixtureStudio())
        check(s.search("指示牌").single().thread.id=="harbor")
        val before=s.value!!;s.edit(before.bubbles.first());check(s.draft.editing!=null)
        s.draft(s.draft.copy(text="修改的输入"));check(s.send());check(s.value!!.bubbles.none{it.text==before.bubbles.first().text})
        check(s.create());check(s.value?.bubbles?.isEmpty()==true);check(s.current.space=="atlas")
    }
    test("UTF-8 byte budget and no-op on non matching stale identity"){
        val g=FixtureStudio()
        val s=Studio(g)
        s.draft(Draft("字".repeat(15000)));check(s.draft.text.isEmpty())
        val t=s.target()!!
        check(g.start(t,"repeat-safe",Draft("first")).status==Receipt.State.STARTED)
        check(g.start(t,"repeat-safe",Draft("first")).status==Receipt.State.STARTED)
        check(g.start(t,"repeat-safe",Draft("different")).status==Receipt.State.REJECTED)
        check(g.read("harbor")!!.bubbles.count{it.text=="first"}==1)
    }
    test("external display stays pinned and excludes prompts and tool/approval cards"){
        val g=FixtureStudio();val s=Studio(g);val ref=s.current
        check(s.select("component"));check(monitorText(MonitorTarget(ref.id,null),s.current,s.value)==null)
        val projection=monitorText(MonitorTarget(ref.id,null),ref,s.peekForMonitor(ref.id))!!
        check(projection.title==ref.name && projection.text==g.read(ref.id)?.bubbles?.last()?.text)
        s.select(ref.id)
        s.draft(Draft("新回合"));check(s.send())
        check(monitorText(MonitorTarget(ref.id,null),ref,s.peekForMonitor(ref.id))==null)
        s.disconnect();check(s.peekForMonitor(ref.id)==null)
    }
    test("question rejects mixed single-select, wrong IDs and stale answer"){
        val s=Studio(FixtureStudio());s.select("review");s.draft(Draft("执行检查"));check(s.send());repeat(13){s.pulse()}
        val t=s.target()!!
        val good=listOf(Answer("format",emptySet(),"分组"),Answer("coverage",setOf("ui","state"),""))
        check(!s.respond(t,"answer",good.dropLast(1)))
        check(!s.respond(t,"answer",listOf(Answer("format",setOf("list"),"表格"),good[1])))
        check(!s.respond(t,"answer",listOf(good[0],good[1].copy(picks=setOf("unknown")))))
        check(s.respond(t,"answer",good));check(!s.respond(t,"answer",good))
    }
    test("read-only origin rejects path overrides, plaintext and tricky authorities"){
        for(url in listOf("http://work.test","https://work.test@else.test","https://work.test/path","https://work.test/?x=a","https://work.test/#x","https://work.test:0","https://work.test:99999"))check(RemoteReadContract.forOrigin(url)==null)
        val read=RemoteReadContract.forOrigin("https://work.test:4848")!!
        check(read.catalog().toString()=="https://work.test:4848/v1/catalog")
        check(read.events("thread_1","epoch",3).toString()=="https://work.test:4848/v1/sessions/thread_1/events?epoch=epoch&after=3")
        for(ref in listOf("../x","%2f","x?foo","//host","x#frag"))check(runCatching {read.snapshot(ref)}.isFailure)
    }
    test("NDJSON framing rejects incomplete, oversized and malformed UTF8"){
        val x=java.io.ByteArrayInputStream("半行\r\n\n".encodeToByteArray())
        check(readStreamLine(x,12)==StreamLine.Frame("半行"))
        check(readStreamLine(x,12)==StreamLine.Keepalive)
        check(readStreamLine(x,12)==StreamLine.End)
        check(readStreamLine(java.io.ByteArrayInputStream("未结束".encodeToByteArray()),12)==StreamLine.Invalid)
        check(readStreamLine(java.io.ByteArrayInputStream("over\n".encodeToByteArray()),3)==StreamLine.Invalid)
        check(readStreamLine(java.io.ByteArrayInputStream(byteArrayOf(0xc3.toByte(),0x28,0x0a)),3)==StreamLine.Invalid)
    }
    test("assistant Markdown types, original/copy fidelity and mixed unicode"){
        val fenced="~".repeat(3)
        val mark=96.toChar()
        val script="alpha "+9.toChar()+"\r\n第二行 🙂  \r\n"
        val raw="## 检查\n\n> 引用第二段\n\n- 列表\n\n正常 **粗体** 和 "+mark+"状态"+mark+"\n\n"+fenced+"kotlin\r\n"+script+fenced
        val doc=readingDocument(raw)
        check(doc.formatted && doc.raw==raw)
        check(doc.blocks.filterIsInstance<ReadingBlock.Heading>().single().text=="检查")
        check(doc.blocks.filterIsInstance<ReadingBlock.Quote>().single().text=="引用第二段")
        check(doc.blocks.filterIsInstance<ReadingBlock.Item>().single().text=="列表")
        val code=doc.blocks.filterIsInstance<ReadingBlock.Code>().single()
        check(code.language=="kotlin" && code.exact==script)
        val runs=readingRuns(doc.blocks.filterIsInstance<ReadingBlock.Text>().single().text)
        check(runs.any{it.style==ReadingStyle.STRONG && it.text=="粗体"})
        check(runs.any{it.style==ReadingStyle.CODE && it.text=="状态"})
        check(runs.joinToString(""){it.text}=="正常 粗体 和 状态")
    }
    test("unsafe and partial markup stays inert, formatting work bounded"){
        val unsafe="<script>window.close()</script>\n[外链](https://remote.test)\n![图](https://remote.test/1)"
        check(!readingDocument(unsafe).formatted && readingDocument(unsafe).raw==unsafe)
        val tick=96.toChar().toString().repeat(3)
        val incomplete="## 标题\n\n"+tick+"ts\n这个围栏未结束"
        check(readingDocument(incomplete).blocks==listOf(ReadingBlock.Text(incomplete)))
        val literal=readingDocument(tick+"ts\n**不渲染**\n"+tick).blocks.single() as ReadingBlock.Code
        check(literal.exact=="**不渲染**\n")
        val long=("> 英文和中文\n").repeat(6000)
        check(readingDocument(long).blocks==listOf(ReadingBlock.Text(long)))
        val complex=("- body\n").repeat(120)
        check(readingDocument(complex).blocks==listOf(ReadingBlock.Text(complex)))
    }
    test("cancel message edit restores the correct existing draft and metadata"){
        val s=Studio(FixtureStudio())
        val keep=Draft("留在甲的草稿",listOf(Clip("only-a.md",22)))
        s.draft(keep);val old=s.value!!.bubbles.first()
        check(s.edit(old));s.draft(s.draft.copy(text="修改中的文字"))
        check(!s.edit(old) && s.draft.text=="修改中的文字")
        check(s.select("component"));s.draft(Draft("乙的草稿"))
        check(!s.cancelEdit());check(s.select("harbor"));check(s.draft.editing==old.id)
        check(s.cancelEdit() && s.draft==keep)
        check(!s.cancelEdit());check(s.select("component") && s.draft.text=="乙的草稿")
    }
    test("accepted edit restores unrelated draft; offline failure retains active edit"){
        val s=Studio(FixtureStudio())
        val keep=Draft("独立未发送文字",listOf(Clip("proof.md",19)))
        s.draft(keep)
        val old=s.value!!.bubbles.first()
        check(!s.edit(old.copy(text="字".repeat(11000))) && s.draft==keep)
        check(s.edit(old));s.draft(s.draft.copy(text="这次才是改写"))
        s.disconnect();check(!s.send() && s.draft.editing==old.id)
        s.reconnect();check(s.send() && s.draft==keep)
        check(s.value!!.bubbles.last{it.owner=="user"}.text=="这次才是改写")
    }
    test("attachment slot changes on cancel, reopen, switch and successful send"){
        val s=Studio(FixtureStudio())
        val original=s.draftSlot()
        val old=s.value!!.bubbles.first()
        check(s.edit(old))
        val editing=s.draftSlot()
        check(editing!=original)
        check(s.cancelEdit() && s.draftSlot()!=original && s.draftSlot()!=editing)
        check(s.edit(old) && s.draftSlot()!=editing)
        val second=s.draftSlot()
        check(s.select("component") && s.draftSlot()!=second)
        check(s.select("harbor") && s.draftSlot()!=second && s.draft.editing==old.id)
        val last=s.draftSlot()
        check(s.send() && s.draftSlot()!=last)
    }
    test("edit receipt rejected without replacing either draft slot"){
        val fixture=FixtureStudio()
        val s=Studio(object:StudioGateway by fixture{
            override fun start(target:Target,requestId:String,draft:Draft)=Receipt(Receipt.State.REJECTED)
        })
        val original=Draft("先前未发送原话",listOf(Clip("file.md",4)))
        s.draft(original)
        check(s.edit(s.value!!.bubbles.first()))
        s.draft(s.draft.copy(text="编辑草稿"))
        val stamp=s.draftSlot()
        check(!s.send() && s.draft.text=="编辑草稿" && s.draftSlot()==stamp)
        check(s.cancelEdit() && s.draft==original)
    }
    test("late file picker A cannot consume newer B receipt even in same existing slot"){
        val same=DraftSlot("harbor",7)
        val first=AttachmentPick(401,same)
        val second=AttachmentPick(402,same)
        check(!second.accepts(first.request,same) && second.accepts(402,same))
        check(!second.accepts(402,same.copy(generation=8)))
    }
    test("turn outline is loaded-only and keeps equal titles on distinct stable IDs"){
        val all=(0..26).flatMap{n->listOf(Bubble("u"+n,"user","  ## 同一个标题\n第二行"),Bubble("a"+n,"assistant","ignored"))}
        val view=Transcript("scope","epoch",1,0,all)
        val items=turnOutline(view)
        check(items.size==25 && items.first()==TurnOutlineRow("u2",1,"同一个标题"))
        check(items.last()==TurnOutlineRow("u26",25,"同一个标题"))
        val tricky=view.copy(bubbles=listOf(
            Bubble("unicode","user","   \r\n🙂".let{it+"🙂".repeat(70)}),
            Bubble("attach","user","",listOf(Clip("private-name",12))),Bubble("empty","user","   ")))
        val more=turnOutline(tricky)
        check(more[0].title=="🙂".repeat(56)+"…")
        check(more[1].title=="附件" && more[2].title=="空白消息")
    }
    test("reading anchors retain identity and offset through reflow and terminal output"){
        val scope=ReadingScope("A","e1")
        val old=listOf(ReadingRow("u0",0),ReadingRow("a0",85),ReadingRow("u1",160),ReadingRow("a1",210))
        val spot=captureReadingAnchor(scope,118,old)!!
        check(spot.messageId=="a0" && spot.offset==33)
        val changed=listOf(ReadingRow("u0",0),ReadingRow("a0",130),ReadingRow("u1",290),ReadingRow("a1",380),ReadingRow("u2",460))
        check(resolveReadingAnchor(scope,spot,changed)==ReadingSeek("a0",163,false))
        check(seekReadingTurn(scope,scope,"u1",changed)==ReadingSeek("u1",290,false))
        check(resolveReadingAnchor(scope.copy(epoch="e2"),spot,changed)==null)
        check(seekReadingTurn(scope.copy(ref="B"),scope,"u1",changed)==null)
        check(captureReadingAnchor(scope,4,listOf(ReadingRow("u1",10)))?.offset==-6)
    }
    test("deleted reading target falls back only to a surviving old adjacent identity"){
        val scope=ReadingScope("A","epoch")
        val old=listOf(ReadingRow("u0",0),ReadingRow("a0",85),ReadingRow("u1",160),ReadingRow("a1",210))
        val spot=captureReadingAnchor(scope,173,old)!!
        check(resolveReadingAnchor(scope,spot,old.filter{it.messageId!="u1"})==ReadingSeek("a0",85,true))
        check(resolveReadingAnchor(scope,spot,listOf(ReadingRow("a1",420)))==ReadingSeek("a1",420,true))
        check(resolveReadingAnchor(scope,spot,listOf(ReadingRow("new",120)))==null)
        check(seekReadingTurn(scope,scope,"u1",old+ReadingRow("u1",300))==null)
        check(seekReadingTurn(scope,scope,"missing",old)==null)
    }
    test("shorter message clamps saved offset before next measured id"){
        val scope=ReadingScope("a","epoch-1")
        val spot=captureReadingAnchor(scope,115,listOf(ReadingRow("u0",0),ReadingRow("a0",82),ReadingRow("u1",160)))!!
        check(resolveReadingAnchor(scope,spot,listOf(ReadingRow("u0",0),ReadingRow("a0",130),ReadingRow("u1",146)))==ReadingSeek("a0",145,false))
    }
    test("composition and ordinary Enter never send; hardware command sends only once"){
        fun key(physical:Boolean=true,shortcut:Boolean=true,other:Boolean=false,down:Boolean=true,repeat:Boolean=false,composing:Boolean=false,enter:Boolean=true)=
            composerKeyAction(enter,physical,shortcut,other,down,repeat,composing)
        check(key()==ComposerKeyAction.SEND)
        check(key(physical=false)==ComposerKeyAction.EDIT)
        check(key(shortcut=false)==ComposerKeyAction.EDIT)
        check(key(other=true)==ComposerKeyAction.EDIT)
        check(key(enter=false)==ComposerKeyAction.EDIT)
        check(key(composing=true)==ComposerKeyAction.CONSUME)
        check(key(repeat=true)==ComposerKeyAction.CONSUME)
        check(key(down=false)==ComposerKeyAction.CONSUME)
    }
    test("current find uses exact UTF-16 message offsets for duplicate Unicode hits"){
        val sample="前灯😀 / 灯😀"
        val t=Transcript("a","epoch-1",1,0,listOf(
            Bubble("u1","user",sample),
            Bubble("a1","assistant","灯😀讨论"),
            Bubble("t1","tool","灯😀"),
        ),tools=listOf(Tool("step","灯😀","灯😀")))
        val q="灯😀"
        val found=findCurrentConversation(t,q)!!
        check(!found.partial && found.scope==ReadingScope("a","epoch-1"))
        check(found.hits.map{it.messageId to it.start}==listOf(
            "u1" to sample.indexOf(q),"u1" to sample.lastIndexOf(q),"a1" to 0))
        check(found.hits.all{it.end-it.start==3 && it.matched==q && validCurrentFindHit(t,q,it)})
        check(findCurrentConversation(t,"😀")!!.hits.size==3)
        check(findCurrentConversation(t,"\uDE00")!!.hits.isEmpty())
    }
    test("current find retains append-safe hits and rejects stale body, epoch, scope and repeated ids"){
        val m=Bubble("item","assistant","## Markdown Cat, cat")
        val t=Transcript("a","epoch-1",1,0,listOf(m))
        val q="CAT"
        val h=findCurrentConversation(t,q)!!.hits
        check(h.map{it.matched}==listOf("Cat","cat"))
        check(h.all{validCurrentFindHit(t,q,it)})
        val selected=h.last()
        check(validCurrentFindHit(t.copy(seq=1,bubbles=listOf(m.copy(text=m.text+" continues"))),q,selected))
        check(!validCurrentFindHit(t.copy(bubbles=listOf(m.copy(text="new "+m.text))),q,selected))
        check(!validCurrentFindHit(t.copy(ref="b"),q,selected))
        check(!validCurrentFindHit(t.copy(epoch="epoch-2"),q,selected))
        check(!validCurrentFindHit(t,"dog",selected))
        val duplicate=t.copy(bubbles=listOf(m,m.copy(owner="tool")))
        check(!validCurrentFindHit(duplicate,q,selected) && findCurrentConversation(duplicate,q)!!.hits.isEmpty())
        check(findCurrentConversation(t,"##")!!.hits.single().start==0)
    }
    test("current find bounds newest loaded text, query size, results and cancellation"){
        val messages=(1..51).map{Bubble("u-"+it,"user","tag-"+it)}
        val t=Transcript("a","epoch-1",1,0,messages)
        val newest=findCurrentConversation(t,"tag-")!!
        check(newest.partial && newest.hits.size==50 && newest.hits.first().messageId=="u-2")
        val large=t.copy(bubbles=listOf(Bubble("solo","assistant","older "+"x".repeat(321_000)+" newer")))
        check(findCurrentConversation(large,"older")!!.let{it.partial && it.hits.isEmpty()})
        check(findCurrentConversation(large,"newer")!!.let{it.partial && it.hits.single().start>320_000})
        check(findCurrentConversation(large,"y".repeat(129))!!.let{it.partial && it.hits.isEmpty()})
        val many=t.copy(bubbles=listOf(Bubble("many","user","a".repeat(402))))
        check(findCurrentConversation(many,"aa")!!.let{it.partial && it.hits.size==200 && it.hits[199].start==398})
        val exactly=many.copy(bubbles=listOf(Bubble("many","user","a".repeat(400))))
        check(findCurrentConversation(exactly,"aa")!!.let{!it.partial && it.hits.size==200})
        var checkpoints=0
        check(findCurrentConversation(large,"missing"){++checkpoints>=6}==null && checkpoints==6)
        check(findCurrentConversation(t,"tag-"){true}==null)
    }
    test("local paste keeps PC threshold and replaces exact selection only after confirmation"){
        val text="甲🙂乙"
        val inline=planLocalPaste(text,1,3,listOf("k".repeat(1000))) as PastePlan.Inline
        check(inline.edit.start==1 && inline.edit.end==3)
        val plan=planLocalPaste(text,1,3,listOf("字".repeat(1001))) as PastePlan.Preview
        check(plan.chars==1001 && plan.edit.text.length==1001 && plan.excerpt==plan.edit.text)
        check(text.replaceRange(plan.edit.start,plan.edit.end,plan.edit.text)=="甲"+"字".repeat(1001)+"乙")
        val middle=planLocalPaste(text,2,2,listOf("x")) as PastePlan.Inline
        check(middle.edit.start==3 && middle.edit.end==3)
        val two=planLocalPaste("",0,0,listOf("一","二")) as PastePlan.Inline
        check(two.edit.text=="一\n二")
    }
    test("large paste and IME payloads cannot materialize the entire clipboard"){
        val huge=object:CharSequence{
            override val length=50_000_000
            override fun get(index:Int):Char{
                check(index<=1_200){"read beyond excerpt"}
                return '字'
            }
            override fun subSequence(startIndex:Int,endIndex:Int):CharSequence=error("no slicing provider")
            override fun toString():String=error("no full conversion")
        }
        val plan=planLocalPaste("before",1,3,listOf(huge)) as PastePlan.Blocked
        check(plan.excerpt.length==1_200 && plan.reason==PasteIssue.TOO_LARGE)
        check(!fitsDraftReplacement("",0,0,huge,0,huge.length))
        check(planLocalPaste("",0,0,List(9){"a"}) is PastePlan.Blocked)
        val overflow=planLocalPaste("甲".repeat(10_920),0,0,listOf("乙".repeat(3))) as PastePlan.Blocked
        check(overflow.reason==PasteIssue.TOO_LARGE)
        check(fitsDraftReplacement("甲".repeat(10_920),0,1,"乙",0,1))
    }
    test("local paste undo is exact and bound to the original draft generation"){
        val origin=DraftSlot("alpha",4)
        val u=PasteUndo(origin,"before",1,3,"bcorrectore")
        check(u.accepts(origin,"bcorrectore"))
        check(!u.accepts(origin.copy(generation=5),"bcorrectore"))
        check(!u.accepts(origin.copy(ref="beta"),"bcorrectore"))
        check(!u.accepts(origin,"bcorrectore+new edits"))
    }
    test("local resume round-trips bounded drafts and identity-only reading bookmarks"){
        val who=SavedThread("harbor","atlas","旧码头")
        val scope=ReadingScope(who.ref,"fixture-2")
        val bookmark=ReadingAnchor(scope,"assistant-4",-6,listOf("user-4"),listOf("user-5"))
        val state=LocalResumeState(
            who,
            listOf(SavedDraft(who,"甲🙂乙\n"),SavedDraft(who,"待恢复的修改副稿",true)),
            listOf(SavedReading(bookmark,true)),
        )
        val bytes=encodeLocalResume(state)!!
        check(decodeLocalResume(bytes)==state)
        check(bytes.contentEquals(encodeLocalResume(state)!!))
        val moved=resolveReadingAnchor(scope,bookmark,listOf(ReadingRow("assistant-4",120),ReadingRow("user-5",145)))
        check(moved==ReadingSeek("assistant-4",114,false))
        check(resolveReadingAnchor(ReadingScope("harbor","replacement"),bookmark,listOf(ReadingRow("assistant-4",120)))==null)
    }
    test("local resume rejects unknown format, malformed UTF-8, incomplete and trailing records"){
        val who=SavedThread("X","a","刻度")
        val bytes=encodeLocalResume(LocalResumeState(who,emptyList(),emptyList()))!!
        for(n in 0 until bytes.size)check(decodeLocalResume(bytes.copyOf(n))==null)
        check(decodeLocalResume(bytes+byteArrayOf(0))==null)
        check(decodeLocalResume(bytes.copyOf().apply{this[5]=2})==null)
        check(decodeLocalResume(bytes.copyOf().apply{this[6]=2})==null)
        check(decodeLocalResume(bytes.copyOf().apply{this[8]=127})==null)
        check(decodeLocalResume(bytes.copyOf().apply{this[12]=0xff.toByte()})==null)
        check(decodeLocalResume(ByteArray(LOCAL_RESUME_MAX_BYTES+1))==null)
    }
    test("local resume caps candidates without slicing text or treating titles as identity"){
        val first=SavedThread("one","home","同名")
        val second=SavedThread("two","home","同名")
        val crossSpace=SavedThread("one","work","同名")
        val full="a".repeat(32_768)
        val illegal="\uD800"
        val toSave=LocalResumeState(
            first,listOf(
                SavedDraft(first,full),SavedDraft(first,"ignored duplicate"),
                SavedDraft(second,"正文"),SavedDraft(crossSpace,"另一空间"),SavedDraft(second,illegal,true),
            )+List(30){SavedDraft(SavedThread("thread-$it","home","续稿 $it"),full)},
            List(9){SavedReading(ReadingAnchor(ReadingScope("thread-$it","e"),"message",10,emptyList(),emptyList()),it==0)},
        )
        val trimmed=normalizeLocalResume(toSave)
        check(trimmed.partial && trimmed.drafts.size==LOCAL_RESUME_MAX_DRAFTS && trimmed.reading.size==LOCAL_RESUME_MAX_READING)
        check(trimmed.drafts[0].text==full && trimmed.drafts[1].thread==second && trimmed.drafts[2].thread==crossSpace)
        check(trimmed.drafts.none{it.recovery})
        val wire=encodeLocalResume(toSave)!!
        check(wire.size<=LOCAL_RESUME_MAX_BYTES && decodeLocalResume(wire)==trimmed)
        val none=normalizeLocalResume(LocalResumeState(null,listOf(SavedDraft(first,full+"a")),emptyList()))
        check(none.partial && none.drafts.isEmpty())
    }
    test("local resume keeps distinct recovery drafts for the same missing thread"){
        val origin=SavedThread("new-6","atlas","draft recovery")
        val compound=LocalResumeState(null,listOf(
            SavedDraft(origin,"ordinary"),SavedDraft(origin,"ordinary stale"),
            SavedDraft(origin,"alpha",true),SavedDraft(origin,"beta",true),SavedDraft(origin,"alpha",true),
        ),emptyList())
        val decoded=decodeLocalResume(encodeLocalResume(compound)!!)!!
        check(decoded.partial)
        check(decoded.drafts.map{it.text}==listOf("ordinary","alpha","beta"))
        check(decoded.drafts.map{it.recovery}==listOf(false,true,true))
    }

    test("restart restores text by stable workspace and session, never attachments"){
        val s=Studio(FixtureStudio())
        s.draft(Draft("甲的纸面草稿",listOf(Clip("禁止写入的附件预览.txt",23))))
        check(s.select("component"))
        s.draft(Draft("乙的纸面草稿"))
        val saved=s.localResumeSnapshot(emptyList())
        check(saved.active?.ref=="component" && saved.drafts.size==2)
        val bytes=checkNotNull(encodeLocalResume(saved))
        check(!bytes.decodeToString().contains("禁止写入的附件预览"))
        val fresh=Studio(FixtureStudio())
        fresh.restoreLocalResume(checkNotNull(decodeLocalResume(bytes)))
        check(fresh.current.id=="component" && fresh.draft==Draft("乙的纸面草稿"))
        check(fresh.select("harbor") && fresh.draft==Draft("甲的纸面草稿"))
    }
    test("pending edit and reused ephemeral id can only become explicit unsent recovery"){
        val s=Studio(FixtureStudio())
        s.draft(Draft("本来的未发输入"))
        check(s.edit(s.value!!.bubbles.first()))
        s.draft(s.draft.copy(text="未完成旧消息的改写"))
        check(s.create())
        val volatileThread=s.current
        s.draft(Draft("不能混进同号新会话"))
        val saved=checkNotNull(decodeLocalResume(checkNotNull(encodeLocalResume(s.localResumeSnapshot(emptyList())))))
        check(saved.active==null)
        val fresh=Studio(FixtureStudio())
        check(fresh.create() && fresh.current==volatileThread)
        fresh.restoreLocalResume(saved)
        check(fresh.draft==Draft())
        val ephemeral=fresh.localRecoveries().single{it.text=="不能混进同号新会话"}
        check(fresh.takeLocalRecovery(ephemeral) && fresh.draft==Draft("不能混进同号新会话"))
        check(fresh.select("harbor") && fresh.draft==Draft("本来的未发输入"))
        check(fresh.localRecoveries().any{it.text=="未完成旧消息的改写"})
        check(!fresh.takeLocalRecovery(fresh.localRecoveries().single{it.text=="未完成旧消息的改写"}))
    }
    test("wrong workspace resume neither selects nor fills a conversation with same id"){
        val wrong=SavedThread("component","atlas","同名但不同归属")
        val target=Studio(FixtureStudio())
        target.restoreLocalResume(LocalResumeState(wrong,listOf(SavedDraft(wrong,"别串进微光工坊")),emptyList()))
        check(target.current.id=="harbor" && target.localRecoveries().single().text=="别串进微光工坊")
        check(target.select("component") && target.draft==Draft() && target.localRecoveries().isEmpty())
    }
    test("restart writer ownership rejects an obsolete Activity lease and its receipt"){
        val owner=ResumeOwner()
        val a=owner.claim()
        check(owner.owns(a) && !owner.owns(0))
        val b=owner.claim()
        check(!owner.owns(a) && owner.owns(b) && b!=a)
        val c=owner.claim()
        check(!owner.owns(a) && !owner.owns(b) && owner.owns(c))
    }
    test("a non-opted-in gateway cannot inspect or emit local resume drafts"){
        val sample=FixtureStudio()
        val gateway=object:StudioGateway by sample{
            override fun admitsLocalResume()=false
        }
        val s=Studio(gateway)
        s.draft(Draft("只有本轮内存草稿"))
        val known=SavedThread("harbor","atlas","同号")
        s.restoreLocalResume(LocalResumeState(known,listOf(SavedDraft(known,"不应恢复")),emptyList()))
        check(s.draft.text=="只有本轮内存草稿" && !s.localResumeEnabled() && s.localRecoveries().isEmpty())
        check(s.localResumeSnapshot(emptyList())==LocalResumeState(null,emptyList(),emptyList()))
    }
    test("session rail has exactly one selected group and uses Recent only when its primary group is folded"){
        val all=RailGroup.entries
        for(bits in 0 until (1 shl all.size)){
            val collapsed=all.filterIndexed { i,_->bits and (1 shl i)!=0 }.toSet()
            for(archived in listOf(false,true))for(pinned in listOf(false,true))for(recent in listOf(false,true)){
                val place=SessionRail(collapsed).placement(pinned,archived,recent)
                val home=if(archived)RailGroup.ARCHIVE else if(pinned)RailGroup.PINNED else RailGroup.WORKSPACE
                check(place.primary==home)
                val expected=when{
                    home !in collapsed->home
                    !archived && recent && RailGroup.RECENT !in collapsed->RailGroup.RECENT
                    else->null
                }
                check(place.highlighted==expected)
            }
        }
    }
    test("Recent filters and deduplicates unavailable session IDs before its five-row cap"){
        val known=setOf("B","C","D","E","F","G")
        check(recentRailRefs(listOf("A","B","C","D","E","F","G"),known)==listOf("B","C","D","E","F"))
        check(recentRailRefs(listOf("gone","arch","also","removed","A","G","G","F","E","D","C","B"),known)==listOf("G","F","E","D","C"))
        check(recentRailRefs(listOf("unknown","B","B","G"),known)==listOf("B","G"))
        check(recentRailRefs(listOf("A","missing"),known).isEmpty() && recentRailRefs(emptyList(),known).isEmpty())
    }
    test("keyboard rail focus keys never substitute the same title or an unrequested Recent alias"){
        val key=RailFocusKey(RailGroup.PINNED,"story")
        val pinned=RailFocusKey(RailGroup.PINNED)
        val workspace=RailFocusKey(RailGroup.WORKSPACE)
        val recent=RailFocusKey(RailGroup.RECENT,"story")
        check(railFocusCandidates(null).isEmpty())
        check(railFocusCandidates(key)==listOf(key,pinned,workspace))
        check(railFocusCandidates(key).firstOrNull { it in setOf(recent,pinned,workspace) }==pinned)
        check(railFocusCandidates(key).firstOrNull { it in setOf(recent,workspace) }==workspace)
        check(railFocusCandidates(recent).first()==recent)
        check(railFocusCandidates(workspace)==listOf(workspace))
    }
    test("attachment preview is opt-in for small plain text or markdown and metadata is bounded"){
        check(canPreviewLocalAttachment(Clip("NOTES.MD",-1L)))
        check(canPreviewLocalAttachment(Clip("sample.txt",LOCAL_ATTACHMENT_PREVIEW_LIMIT.toLong())))
        check(!canPreviewLocalAttachment(Clip("large.txt",LOCAL_ATTACHMENT_PREVIEW_LIMIT+1L)))
        check(!canPreviewLocalAttachment(Clip("spoof.txt.pdf",1)))
        check(!canPreviewLocalAttachment(Clip("image.svg",6)))
        check(!canPreviewLocalAttachment(Clip("wrong.md",-2)))
        check(localAttachmentLabel(" A\u202E\u0000.txt ")=="A.txt")
        check(localAttachmentLabel("x".repeat(255)+"🌟")=="x".repeat(255))
    }
    test("attachment preview rejects extra bytes, binary, malformed UTF-8 and keeps inert text"){
        val max=ByteArray(LOCAL_ATTACHMENT_PREVIEW_LIMIT){'a'.code.toByte()}
        val exact=readLocalAttachmentPreview(java.io.ByteArrayInputStream(max))
        check(exact is LocalAttachmentPreview.Text && exact.truncated && exact.value.length==LOCAL_ATTACHMENT_DISPLAY_LIMIT)
        val larger=java.io.ByteArrayInputStream(max+ByteArray(27){1})
        check(readLocalAttachmentPreview(larger)==LocalAttachmentPreview.TooLarge && larger.available()==26)
        check(readLocalAttachmentPreview(java.io.ByteArrayInputStream(byteArrayOf(0xC3.toByte(),0x28)))==LocalAttachmentPreview.NotUtf8)
        check(readLocalAttachmentPreview(java.io.ByteArrayInputStream(byteArrayOf(0)))==LocalAttachmentPreview.NotUtf8)
        val sample="<script>literal</script>\n[外链](https://example.invalid)\t🌟"
        check(readLocalAttachmentPreview(java.io.ByteArrayInputStream(("\uFEFF"+sample).toByteArray()))==LocalAttachmentPreview.Text(sample))
        val lines=readLocalAttachmentPreview(java.io.ByteArrayInputStream("\n".repeat(14_000).toByteArray()))
        check(lines is LocalAttachmentPreview.Text && lines.truncated && lines.value.count{it=='\n'}==LOCAL_ATTACHMENT_DISPLAY_LINES-1)
        val pairAtEdge="x".repeat(LOCAL_ATTACHMENT_DISPLAY_LIMIT-1)+"🌟tail"
        val visible=readLocalAttachmentPreview(java.io.ByteArrayInputStream(pairAtEdge.toByteArray()))
        check(visible is LocalAttachmentPreview.Text && visible.truncated && visible.value.length==LOCAL_ATTACHMENT_DISPLAY_LIMIT-1)
        val ignored=java.io.ByteArrayInputStream(max)
        check(readLocalAttachmentPreview(ignored){true}==LocalAttachmentPreview.Unavailable && ignored.available()==max.size)
    }
    test("accepted ToolStep receipt is identity-bound; equal snapshot has no certificate"){
        val g=FooterEvidenceGateway()
        val c=Studio(g)
        val old=checkNotNull(c.value)
        g.push(g.tool(1,"start"))
        val r=checkNotNull(c.pulseWithToolStepReceipt())
        val next=checkNotNull(c.value)
        check(old.bubbles===next.bubbles && next.bubbles.size==192)
        check(canReplaceOnlyToolFooter(old,next,r))
        check(!canReplaceOnlyToolFooter(old.copy(),next,r))
        check(!canReplaceOnlyToolFooter(old,next.copy(),r))
        check(!canReplaceOnlyToolFooter(old,next,null))
        check(!canReplaceOnlyToolFooter(old,next,AppliedToolStep(old,next,r.frame.copy(seq=2))))
        check(!canReplaceOnlyToolFooter(old,next,AppliedToolStep(old,next,r.frame.copy(update=Update.Reply("msg-191","delta")))))
        check(!canReplaceOnlyToolFooter(old,next,AppliedToolStep(old,next,g.tool(1,"not-rendered"))))
        g.snapshot=next.copy(seq=2,tools=listOf(Tool("build","Build","snapshot")))
        g.batch=null
        check(c.pulseWithToolStepReceipt()==null && c.value===g.snapshot)
    }
    test("ToolStep route never substitutes for duplicate, gap, multi-frame, terminal or approval refresh"){
        val g=FooterEvidenceGateway()
        val c=Studio(g)
        g.push(g.tool(1,"start"))
        check(c.pulseWithToolStepReceipt()!=null)
        g.push(g.tool(1,"duplicate"),g.tool(2,"second"))
        check(c.pulseWithToolStepReceipt()?.frame?.seq==2L)
        g.push(g.tool(2,"duplicate"))
        check(c.pulseWithToolStepReceipt()==null)
        g.push(g.tool(3,"third"),g.tool(4,"fourth"))
        check(c.pulseWithToolStepReceipt()==null && c.value?.seq==4L)
        // Valid first step must not survive a later gap requiring authoritative read.
        g.snapshot=checkNotNull(c.value).copy(seq=8)
        g.push(g.tool(5,"abandoned"),g.tool(7,"gap"))
        check(c.pulseWithToolStepReceipt()==null && c.value===g.snapshot)
        g.snapshot=checkNotNull(c.value).copy(seq=9,phase=RunPhase.COMPLETE,turn=null)
        g.push(Frame(g.ref,g.epoch,9,g.turn,Update.Settle(RunPhase.COMPLETE)))
        check(c.pulseWithToolStepReceipt()==null && c.value?.phase==RunPhase.COMPLETE)
        val reader=Studio(FooterEvidenceGateway())
        val approveGate=FooterEvidenceGateway()
        val approved=Studio(approveGate)
        val card=PendingCard("approve",1,approveGate.turn,"Authorize","synthetic",listOf(CardAction("deny","Deny",false)))
        approveGate.push(Frame(approveGate.ref,approveGate.epoch,1,approveGate.turn,Update.Hold(card)))
        check(approved.pulseWithToolStepReceipt()==null && approved.target()?.card==card)
        check(reader.value?.bubbles?.size==192)
    }
    test("tool footer remains excluded for changed body, permission target, lifecycle, or scope"){
        val g=FooterEvidenceGateway()
        val old=g.snapshot
        val frame=g.tool(1,"start")
        val step=frame.update as Update.ToolStep
        val next=old.copy(seq=1,tools=listOf(step.tool))
        fun requiresExisting(b:Transcript,n:Transcript,f:Frame=frame){
            check(!canReplaceOnlyToolFooter(b,n,AppliedToolStep(b,n,f)))
        }
        val card=PendingCard("approve",1,g.turn,"Authorize","synthetic",listOf(CardAction("deny","Deny",false)))
        requiresExisting(old,next.copy(card=card))
        requiresExisting(old.copy(card=card),next)
        requiresExisting(old,next.copy(revision=2))
        requiresExisting(old,next.copy(phase=RunPhase.COMPLETE))
        requiresExisting(old,next.copy(ref="other"))
        requiresExisting(old,next.copy(epoch="other"))
        requiresExisting(old,next.copy(turn="other"))
        requiresExisting(old,next.copy(seq=2),frame.copy(seq=2))
        requiresExisting(old,next.copy(bubbles=next.bubbles.toList()))
        requiresExisting(old,next.copy(bubbles=old.bubbles.dropLast(1)))
        requiresExisting(old.copy(bubbles=emptyList()),next.copy(bubbles=emptyList()))
    }
    println("PASS: "+passed+" suites")
}
private class FooterEvidenceGateway:StudioGateway{
    val ref="footer-fixture"
    val epoch="offline-epoch"
    val turn="offline-turn"
    var snapshot=Transcript(ref,epoch,1,0,List(192){i->Bubble("msg-$i",if(i%2==0)"user" else "assistant","Synthetic $i")},
        phase=RunPhase.STREAMING,turn=turn)
    var batch:List<Frame>?=emptyList()
    fun tool(seq:Long,stage:String)=Frame(ref,epoch,seq,turn,Update.ToolStep(Tool("build","Build",stage)))
    fun push(vararg frames:Frame){batch=frames.toList()}
    override fun index()=Index(listOf(Space("footer","Synthetic owner","Offline")),listOf(ThreadRef(ref,"footer","Synthetic session")))
    override fun read(ref:String)=snapshot.takeIf{it.ref==ref}
    override fun events(ref:String,epoch:String,after:Long)=batch
    override fun pulse()=Unit
    override fun start(target:Target,requestId:String,draft:Draft)=Receipt(Receipt.State.REJECTED)
    override fun stop(target:Target,requestId:String)=Receipt(Receipt.State.REJECTED)
    override fun respond(target:Target,requestId:String,actionId:String,answers:List<Answer>)=Receipt(Receipt.State.REJECTED)
    override fun search(query:String)=emptyList<SearchHit>()
    override fun newThread(space:String):ThreadRef?=null
}