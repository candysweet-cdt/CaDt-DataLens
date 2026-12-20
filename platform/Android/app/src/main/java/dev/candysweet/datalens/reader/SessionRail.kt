package dev.candysweet.datalens.reader

internal enum class RailGroup { PINNED, WORKSPACE, RECENT, ARCHIVE }
internal data class RailPlacement(val primary:RailGroup,val highlighted:RailGroup?)
internal class SessionRail(private val folded:Set<RailGroup>) {
    fun placement(pinned:Boolean,archived:Boolean,listedInRecent:Boolean):RailPlacement {
        val primary=when {archived->RailGroup.ARCHIVE;pinned->RailGroup.PINNED;else->RailGroup.WORKSPACE}
        val highlight=when {
            primary !in folded->primary
            !archived && listedInRecent && RailGroup.RECENT !in folded->RailGroup.RECENT
            else->null
        }
        return RailPlacement(primary,highlight)
    }
}


/** Keep the most recent visible runs, not merely the visible subset of the first five IDs. */
internal fun recentRailRefs(runOrder:List<String>,activeRefs:Set<String>):List<String> =
    runOrder.asSequence().filter { it in activeRefs }.distinct().take(5).toList()


/** The same session can appear twice; its keyboard location belongs to its visual section. */
internal data class RailFocusKey(val group:RailGroup,val ref:String?=null)

internal fun railFocusCandidates(previous:RailFocusKey?):List<RailFocusKey> = previous?.let{
    listOf(it,RailFocusKey(it.group),RailFocusKey(RailGroup.WORKSPACE)).distinct()
}.orEmpty()
