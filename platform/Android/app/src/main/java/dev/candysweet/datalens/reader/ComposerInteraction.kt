package dev.candysweet.datalens.reader

internal data class ComposerSelection(val slot:DraftSlot,val start:Int,val end:Int)
internal enum class ComposerKeyAction { EDIT, CONSUME, SEND }

/** Only a deliberate physical shortcut can send; normal and IME Enter still belong to the EditText. */
internal fun composerKeyAction(
    enter:Boolean,physical:Boolean,shortcut:Boolean,otherModifier:Boolean,
    down:Boolean,repeated:Boolean,composing:Boolean,
):ComposerKeyAction {
    if(!enter || !physical || !shortcut || otherModifier)return ComposerKeyAction.EDIT
    return if(down && !repeated && !composing)ComposerKeyAction.SEND else ComposerKeyAction.CONSUME
}
