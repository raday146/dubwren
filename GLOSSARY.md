# Dubwren

Dubwren turns an AI-generated song sketch into separated stems, which the producer can mix, layer with their own drums and master on their own machine. SPEC.md is the source of truth. This file fixes the words.

## Source & separation

**Source**:
The audio file the user imported, kept untouched.
_Avoid_: input, original track

**Conformed source**:
The source decoded at the project sample rate (44.1 kHz). It is what Demucs reads, and the reference that stems are compared with and subtracted from, sample by sample.
_Avoid_: resampled source, source.wav (when the rate matters)

**Separation**:
One Demucs run on a source that produces a set of raw stems, identified by its stems key.
_Avoid_: split, separation mode

**Stem count**:
How many stems a separation produces: 4 or 6.
_Avoid_: mode, Drum Split, 2-stem mode

**Stem**:
One instrument part of the source: drums, bass, vocals, other, guitar or piano.
_Avoid_: track (a track is a mixer channel), part

**Raw stem**:
A stem exactly as Demucs wrote it. It is never modified.

**Derived stem**:
A stem computed from the conformed source and raw stems, never by Demucs directly.

**no_drums**:
The derived stem holding everything except the drums. It is made either by `minus` (conformed source − drums) or by `add` (the sum of the other stems).
_Avoid_: instrumental, drumless, minus-one

**Unprocessed**:
A raw or derived stem: the "Raw" side of a track's Raw/Prep toggle.
_Avoid_: original, dry

**Prepped file**:
The output of a Prep Preset for one stem.
_Avoid_: processed stem, wet stem

**Guide**:
A track that plays the separated AI drums, muted unless the user solos it or A/Bs it against the drum loop. It is the timing and level reference for a drop-in drum loop.
_Avoid_: reference stem, original drums

## Presets

**Prep Preset**:
A named, versioned recipe. It says which stems it needs, what to derive, and which steps to apply to each output after separation.
_Avoid_: preset (bare), mode, chain preset

**Custom Prep Preset**:
A user-saved snapshot of another Prep Preset's values, with the same structure as its parent.
_Avoid_: user preset

**Op**:
One kind of processing in the closed prep vocabulary, such as highpass, saturate or monoBass.
_Avoid_: filter, effect

**Step**:
One configured op inside an output's chain.
_Avoid_: stage, node

**Knob**:
A control a Prep Preset exposes that sets one or more step values at once.
_Avoid_: param, setting

**Linked gain**:
The one common gain applied to every output of a prep run so the loudest fits under the ceiling. Balance between stems is unchanged.
_Avoid_: normalization, per-stem gain

**Master Preset**:
A named starting point for the mastering chain: Safe, Warm or Vintage.
_Avoid_: preset (bare)

**Song**:
What the screens call a project (the Library's "Your songs"). In the core, the contracts and the files it is a project; `Song` in the UI's code is a project's entry in the Library.

## Mixer

**Track**:
One channel strip in the mixer: either a stem track or an aux layer.
_Avoid_: channel, lane

**Stem track**:
A track that plays a stem, either its unprocessed or its prepped file.

**Variant**:
Which file a stem track plays: unprocessed ("raw") or prepped.

**Aux layer**:
A track that plays a file the user dropped in, such as a drum loop or an ambience bed.
_Avoid_: sample, loop track

**First-beat marker**:
The user-placed time of beat one. With the project BPM it defines the bar grid.
_Avoid_: downbeat (it is not detected)

**Section**:
A named region of the timeline, such as Verse or Chorus, that ends where the next one begins.
_Avoid_: marker, region

**Exclusive Solo**:
Soloing one stem and clearing every other solo. It is what a plain click on Solo and the `S` key do; ⌘-click adds or removes instead.
_Avoid_: solo-exclusive, Alt-solo

**Mix check**:
A deterministic report on the song: loop timing and loop phase in the mix; loudness, stereo phase, mono low end and clipping in the mastered song. Each passes or warns; the two loop checks can also say "can't tell" or only inform. There is no overall score.
_Avoid_: analysis, score, detection

**Monitor mode**:
A listening-only check (Stereo, Mono, Small Speaker, Side-Only) that never affects renders.

**Render**:
The engine's offline processing of the project into a file.

**Finished song**:
The whole song mixed and mastered, sample for sample as it is exported at 44.1 kHz. A project keeps the few that were used last.
_Avoid_: final mix, bounce

**Exact preview**:
The marked 30 seconds of the finished song, to listen to on Master. The live preview only comes close to it.
_Avoid_: bounce, exact bounce

**Bounce**:
A render of one section of the song for A/B listening on Mix. Not built yet (SPEC §6 Later). The part that Master plays is an exact preview.
_Avoid_: preview render

**Export**:
The final deliverable files plus their local manifest.

**Stems from the mix**:
An export with one file per track that is heard, aux layers too, as it goes into the mix: after its strip and, on the Hybrid Bus, its inserts and the duck. On screen "Stems from your mix".
_Avoid_: processed stems, stem export (that is Export Stems, the prepped files)

## Hybrid Bus

**Key track**:
The drop-in drum loop. It drives the duck and is what Auto-Match adjusts.
_Avoid_: key loop, new drums, sidechain track

**Drum Loop slot**:
The place under the guide where the user loads one drum loop, aligns it and compares it with the guide. The loaded loop is the key track.
_Avoid_: loop slot, drum layer panel

**Seam treatment**:
The deterministic shaping of a looping layer's repeat point (a 15 ms crossfade, or 5 ms fades), written into the loop file that playback, render and the duck all use.
_Avoid_: fade (bare), declick

**Hybrid Bus**:
The mixer-stage bus that makes the key track, the duck targets and the ambience beds sound like one record.
_Avoid_: hybrid preset, glue bus

**Member**:
A track routed into the Hybrid Bus.

**Duck target**:
A member whose low band is ducked by the key track, by default no_drums.

**Control file**:
The precomputed duck curve, one loop period long, played in lockstep with the key track.
_Avoid_: sidechain file, envelope file

**Auto-Match**:
A deterministic analysis that writes ordinary, editable Hybrid Bus and key-track values. It never changes touched values.
_Avoid_: auto-mix, AI match

**Touched**:
A value the user edited by hand, which a normal Auto-Match run leaves alone.

## Separation setup

**Engine**:
Dubwren's own bundled DSP process. It handles analysis, prep, rendering and export, and never runs Demucs.
_Avoid_: sidecar, backend

**Separation engine**:
The Python, PyTorch, Demucs and model files inside the app, read-only, that split a song. The app has no other one. A Python environment on the user's Mac is not one, and is never read or changed.
_Avoid_: a bare "engine" in user-facing copy, env, install

**Damaged**:
A separation engine with a missing or changed file. A split says so; everything else works.
