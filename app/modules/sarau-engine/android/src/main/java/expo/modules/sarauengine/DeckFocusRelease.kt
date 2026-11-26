package expo.modules.sarauengine

/** Tracks when a successful deck replacement may release a deck-only audio focus session. */
internal class DeckFocusRelease {
  private val heldScratchDecks = mutableSetOf<Int>()
  private var deckOnly = true
  private var lastFrame: Double? = null
  private var renderedBlocks = 0
  var pending = false
    private set

  fun onReplacement() {
    if (!deckOnly) return
    pending = true
    resetObservation()
  }

  fun onDeckCommand(type: String, deck: Int, atFrame: Long) {
    if (atFrame >= 0) {
      retainFocus()
      return
    }
    when (type) {
      "scratchStart" -> heldScratchDecks.add(deck)
      "scratchEnd" -> heldScratchDecks.remove(deck)
    }
    resetObservation()
  }

  fun retainFocus() {
    deckOnly = false
    pending = false
  }

  fun shouldRelease(frame: Double, active: Boolean): Boolean {
    if (!pending) return false
    val previous = lastFrame
    lastFrame = frame
    if (previous != null && frame > previous) renderedBlocks++
    if (previous != null && frame < previous) renderedBlocks = 0
    // The first block may have started before the command was queued. Allow
    // another block to process it, then read past its lock-free publication.
    return renderedBlocks >= 3 && !active && heldScratchDecks.isEmpty()
  }

  fun reset() {
    deckOnly = true
    pending = false
    heldScratchDecks.clear()
    resetObservation()
  }

  private fun resetObservation() {
    lastFrame = null
    renderedBlocks = 0
  }
}
