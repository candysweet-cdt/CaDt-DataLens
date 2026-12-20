package dev.candysweet.datalens.reader

/** One current Activity may submit local-state writes. The storage also locks queue admission on this monitor. */
internal class ResumeOwner {
    private var current=0L
    @Synchronized fun claim():Long{check(current<Long.MAX_VALUE);current++;return current}
    @Synchronized fun owns(ticket:Long)=ticket>0 && current==ticket
}
