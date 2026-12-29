/**
 * The tooltips of the less obvious controls, all in one table: one plain sentence each,
 * at most 15 words, on what the control does for the song.
 */
export const TIPS = {
  "step-split": "Take your song apart into drums, bass, vocals and the rest.",
  "step-mix": "Set how loud each part is, and fit in new drums.",
  "step-master": "Give the whole song its final sound and loudness.",
  "step-export": "Save the finished song as a new file.",

  raw: "Hear this part just as it came out of the split.",
  prep: "Hear this part with the changes your preset made.",
  preset: "Choose how the song is taken apart and treated.",
  "old-drums":
    "The song's own drums, silent, to line your new ones up against.",
  "ab-guide": "Hear the song's old drums, to compare the two.",
  "ab-loop": "Hear your new drums in place of the old ones.",

  match: "Set the new drums' level and sound to suit your song.",
  before: "Hear the mix without any of the drum fitting.",
  after: "Hear the mix with your new drums fitted in.",
  level: "Make the new drums louder or quieter in the song.",
  tone: "Make the new drums brighter or duller.",
  "make-room": "Turn the song's bass down for a moment on each kick.",
  glue: "Hold drums and song together, so they sound like one recording.",
  "nudge-earlier":
    "Move the new drums a touch earlier; hold Shift to move more.",
  "nudge-later": "Move the new drums a touch later; hold Shift to move more.",
  nudge: "Slide the new drums until they sit right on the beat.",
  solo: "Play and save only the soloed parts; ⌘-click adds more.",
  mute: "Leave this part out of what you hear and save.",
  "low-cut": "Remove the deep rumble from this part.",
  "high-cut": "Take the bright top off this part.",
  "listen-stereo": "Hear the song as it is, with left and right.",
  "listen-mono": "Hear the song as a single speaker would play it.",
  "listen-small": "Hear the song as a phone's small speaker would play it.",
  "listen-side": "Hear only what differs between left and right.",

  safe: "Keep your mix close to how it is, only louder.",
  warm: "Make the whole song rounder and thicker.",
  vintage: "Make the song sound like it was played from old tape.",
  "earlier-version": "This song still has the older form of this sound.",
  reset: "Put this sound back to its newest settings, undoing your changes.",
  warmth: "Add thickness and a gentle grit to the song.",
  wobble: "Let the pitch sway slowly, like a worn cassette.",
  width: "Make the song sound narrower or wider.",
  movement: "Let the volume rise and fall very slightly.",
  "top-end": "Soften the highest sounds, like old tape does.",
  "your-mix": "Hear your mix before any final sound.",
  mastered: "Hear the song with the final sound on it.",
  exact: "Hear the marked 30 seconds just as they will be saved.",
  check: "Look through the whole song for problems before you save.",

  "file-master": "The finished song with your chosen sound, ready to share.",
  "file-mix": "Your mix without the final sound, for someone else to master.",
  "file-stems": "Each part as its own file, to work on elsewhere.",
  "rate-44100": "The usual choice for releasing music.",
  "rate-48000": "The usual choice for sound that goes under video.",
} as const;

export type TipKey = keyof typeof TIPS;

/**
 * What a control that has a tooltip takes: the key the tooltip is found by, and its text as the
 * control's description, after `also`, what already described it.
 */
export function tip(
  key: TipKey,
  also?: string,
): { "data-tip": TipKey; "aria-describedby": string } {
  return {
    "data-tip": key,
    "aria-describedby": also ? `tip-${key} ${also}` : `tip-${key}`,
  };
}
