package dev.candysweet.datalens.reader

/** Projection is local to a single selected subscription. Never infer completion from a quiet stream. */
data class Card(val id: String, val role: String, val text: String)
data class Snapshot(val ref: String, val epoch: String, val seq: Long, val turn: String, val cards: List<Card>, val finished: Boolean)
data class Event(val ref: String, val epoch: String, val seq: Long, val turn: String, val id: String, val delta: String, val finish: Boolean = false)
data class Ticket(val ref: String, val generation: Long)
enum class Result { APPLIED, IGNORED, RESNAPSHOT }
class Reader {
    private var generation = 0L
    var ticket: Ticket? = null; private set
    var value: Snapshot? = null; private set
    private var invalidated = true
    fun select(ref: String): Ticket {
        require(ref.isNotBlank())
        if (ref != value?.ref) value = null
        invalidated = true
        return Ticket(ref, ++generation).also { ticket = it }
    }
    /** Offline preview may remain visible; late callbacks no longer hold an active ticket. */
    fun disconnect() { generation++; ticket = null }
    fun forget() { disconnect(); value = null; invalidated = true }
    fun snapshot(t: Ticket, s: Snapshot): Boolean {
        if (t != ticket || s.ref != t.ref || s.epoch.isEmpty() || s.seq < 0 || s.turn.isEmpty() ||
            s.cards.size > 128 || s.cards.map { it.id }.toSet().size != s.cards.size ||
            s.cards.any { it.id.isBlank() || it.role !in setOf("user", "assistant") || it.text.length > 12000 } ||
            s.cards.sumOf { it.text.length } > 48000) return false
        val old = value
        if (old != null && s.epoch == old.epoch && s.seq < old.seq) return false
        value = s.copy(cards = s.cards.toList()); invalidated = false
        return true
    }
    private fun refresh(): Result { invalidated = true; return Result.RESNAPSHOT }
    fun event(t: Ticket, e: Event): Result {
        if (ticket != t || e.ref != t.ref) return Result.IGNORED
        val s = value ?: return refresh()
        if (invalidated || e.epoch != s.epoch) return refresh()
        if (e.seq <= s.seq) return Result.IGNORED
        if (e.seq != s.seq + 1 || e.turn != s.turn || s.finished) return refresh()
        if (e.finish) {
            if (e.delta.isNotEmpty()) return refresh()
            value = s.copy(seq = e.seq, finished = true)
        } else {
            val i = s.cards.indexOfFirst { it.id == e.id && it.role == "assistant" }
            if (i < 0 || e.delta.length > 4096 || s.cards[i].text.length + e.delta.length > 12000 ||
                s.cards.sumOf { it.text.length } + e.delta.length > 48000) return refresh()
            val cards = s.cards.toMutableList()
            cards[i] = cards[i].copy(text = cards[i].text + e.delta)
            value = s.copy(seq = e.seq, cards = cards)
        }
        return Result.APPLIED
    }
}

internal enum class WindowMode { ROTATE, COMPACT, SPREAD }
internal fun windowMode(w: Int, h: Int) = when {
    w <= h -> WindowMode.ROTATE
    w < 640 -> WindowMode.COMPACT
    else -> WindowMode.SPREAD
}

