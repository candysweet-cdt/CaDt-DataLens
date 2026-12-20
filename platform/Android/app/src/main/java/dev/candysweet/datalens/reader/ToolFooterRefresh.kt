package dev.candysweet.datalens.reader

/** Only accepted by the same rendered before/current after objects during synchronous pull. */
internal class AppliedToolStep(val before:Transcript,val after:Transcript,val frame:Frame)

/**
 * Necessary projection-level conditions. The view caller must still prove the current attached
 * footer, defer if reading text is selected, and keep the normal anchor/status bookkeeping.
 */
internal fun canReplaceOnlyToolFooter(before:Transcript?,after:Transcript?,receipt:AppliedToolStep?):Boolean {
    if(before==null || after==null || receipt==null || receipt.before!==before || receipt.after!==after)return false
    val frame=receipt.frame
    val step=frame.update as? Update.ToolStep ?: return false
    if(before.phase!=RunPhase.STREAMING || after.phase!=before.phase ||
        before.card!=null || after.card!=null || before.turn==null || after.turn!=before.turn)return false
    if(before.ref!=after.ref || before.epoch!=after.epoch || before.revision!=after.revision ||
        frame.ref!=after.ref || frame.epoch!=after.epoch || frame.turn!=after.turn || frame.seq!=after.seq)return false
    if(before.seq<0 || after.seq<=before.seq || after.seq-before.seq!=1L ||
        before.bubbles!==after.bubbles || after.bubbles.isEmpty() || before.tools==after.tools)return false
    return after.tools==before.tools.filterNot{it.id==step.tool.id}+step.tool
}