package dev.candysweet.datalens.reader

/** Entirely synthetic host projection; no endpoints, identifiers or real conversations are read. */
object Demo {
    data class Topic(val ref: String, val number: String, val title: String, val prompt: String, val parts: List<String>)
    val topics = listOf(
        Topic("harbor", "01", "港口边的阅读室", "给旧码头设计一个可供阅读的小空间。", listOf(
          "把阅读室放在朝向港池的东侧。", "上午的光会先抵达长桌，", "傍晚则留给窗边的座位。\n\n",
          "进门后的第一排书架不靠墙，", "而是与入口错开半步，", "为刚进来的人留出一个停下来的位置。\n\n",
          "旧指示牌可以保留，", "沿着它原来的方向铺一条木地板，", "让人自然走到能望见潮水的地方。")),
        Topic("atlas", "02", "山径手记的目录", "怎样把零散的山径记录编成一本手记？", listOf(
          "不按日期排，先按走路时的节奏分章。", "\n\n上坡收进短句，山脊留给视野，",
          "下山才写沿途遇到的人。", "每章开头放一幅手绘路线，",
          "只标三处让你停下来的地方。", "\n\n最后留一页空白，给下次走回来的人。"))
    )
    fun count(topic: Topic, tick: Int) = (tick / (if (topic.ref == "harbor") 4 else 7)).coerceIn(0, topic.parts.size + 1)
    fun events(topic: Topic, tick: Int, after: Long): List<Event> = (1..count(topic, tick)).filter { it.toLong() > after }.map { n ->
        Event(topic.ref, "fixture-1", n.toLong(), "round-1", "answer", topic.parts.getOrNull(n - 1) ?: "", n > topic.parts.size)
    }
    fun snapshot(topic: Topic, tick: Int): Snapshot {
        val seq = count(topic,tick)
        return Snapshot(topic.ref,"fixture-1",seq.toLong(),"round-1",
            listOf(Card("ask","user",topic.prompt),Card("answer","assistant",topic.parts.take(seq).joinToString(""))),seq > topic.parts.size)
    }
    val lastTick = topics.maxOf { (it.parts.size + 1) * (if (it.ref == "harbor") 4 else 7) }
}
class DemoController(var tick: Int = 0) {
    val reader = Reader()
    var selected = Demo.topics.first(); private set
    var online = true; private set
    init { select(selected) }
    fun select(t: Demo.Topic) {
        selected = t
        val key = reader.select(t.ref)
        if (online) reader.snapshot(key, Demo.snapshot(t, tick)) else reader.disconnect()
    }
    fun step() {
        if (tick < Demo.lastTick) tick++
        if (!online) return
        val key = reader.ticket ?: return
        val events = Demo.events(selected, tick, reader.value?.seq ?: -1)
        for (e in events) if (reader.event(key,e) == Result.RESNAPSHOT) {
            reader.snapshot(key, Demo.snapshot(selected,tick)); break
        }
    }
    fun disconnect() { online = false; reader.disconnect() }
    fun reconnect() { online = true; select(selected) }
    fun restart() { tick = 0; online = true; reader.forget(); select(selected) }
}