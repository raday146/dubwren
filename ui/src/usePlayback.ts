import { useCallback, useEffect, useState } from "react";

import type { BufferCache } from "./mix/bufferCache";
import {
  StemPlayer,
  type LevelWatcher,
  type MixerOptions,
  type LoopRange,
  type Rack,
  type PlayableStem,
  type TransportState,
  type Watcher,
} from "./stemPlayer";

/** The transport as the waveforms see it (§4.4.3). */
export interface Transport {
  /** Length of the stems in seconds. */
  duration: number;
  /** See `StemPlayer.seek`. */
  seek: (seconds: number) => void;
  /** See `StemPlayer.watch`. */
  watch: (watcher: Watcher) => () => void;
}

export interface Playback {
  state: TransportState;
  solos: Set<string>;
  error: string | null;
  play: (stems: PlayableStem[]) => void;
  /** Swaps changed files under a running transport; does nothing otherwise. */
  replace: (stems: PlayableStem[]) => void;
  pause: () => void;
  stop: () => void;
  /** Moves the position; `stems` are what plays on if the transport is running. */
  seek: (seconds: number, stems: PlayableStem[]) => void;
  setMute: (name: string, on: boolean) => void;
  /**
   * Solos only `name`, or clears solo if it was the only one. `additive` instead adds or
   * removes `name` and keeps the others.
   */
  solo: (name: string, additive: boolean) => void;
  watch: Transport["watch"];
  /** See `StemPlayer.watchLevel`. */
  watchLevel: (name: string, watcher: LevelWatcher) => () => void;
  /** See `StemPlayer.forget`. */
  forget: () => void;
  /** Mixer only. See `StemPlayer.setLoop`. */
  setLoop: (range: LoopRange | null) => void;
  /** Mixer only. See `StemPlayer.connect`. */
  connect: () => Rack | null;
  /**
   * Mixer only: what each stem plays. A running transport follows; otherwise the files are
   * read ahead, then the `spare` ones as far as the memory budget goes.
   */
  sync: (stems: PlayableStem[], spare: string[]) => Promise<void>;
}

/** One `StemPlayer` (ADR 0008) for a list of stems, released when the list goes away. */
export function usePlayback(
  mixer?: MixerOptions,
  /** The decoded audio that the project's screens share; without it, a cache of its own. */
  audio?: BufferCache,
): Playback {
  const [state, setState] = useState<TransportState>("stopped");
  // Made on the first render: a waveform starts watching before this hook's effects run.
  const [player] = useState(() => new StemPlayer(setState, mixer, audio));
  const [solos, setSolos] = useState<Set<string>>(new Set());
  const [error, setError] = useState<string | null>(null);

  useEffect(
    () => () => {
      void player.dispose();
    },
    [player],
  );

  const run = useCallback((start: Promise<void> | undefined): void => {
    if (!start) return;
    setError(null);
    start.catch((err: unknown) => {
      setError(`Could not play: ${String(err)}`);
    });
  }, []);

  const play = useCallback(
    (stems: PlayableStem[]): void => {
      run(player.play(stems));
    },
    [player, run],
  );

  const replace = useCallback(
    (stems: PlayableStem[]): void => {
      run(player.replace(stems));
    },
    [player, run],
  );

  const seek = useCallback(
    (seconds: number, stems: PlayableStem[]): void => {
      run(player.seek(seconds, stems));
    },
    [player, run],
  );

  const pause = useCallback((): void => {
    player.pause();
  }, [player]);

  const stop = useCallback((): void => {
    player.stop();
  }, [player]);

  const setMute = useCallback(
    (name: string, on: boolean): void => {
      player.setMute(name, on);
    },
    [player],
  );

  const solo = useCallback(
    (name: string, additive: boolean): void => {
      setSolos((current) => {
        let next: Set<string>;
        if (additive) {
          next = new Set(current);
          if (!next.delete(name)) next.add(name);
        } else {
          const only = current.size === 1 && current.has(name);
          next = new Set(only ? [] : [name]);
        }
        player.replaceSolos(next);
        return next;
      });
    },
    [player],
  );

  const watch = useCallback<Transport["watch"]>(
    (watcher) => player.watch(watcher),
    [player],
  );

  const watchLevel = useCallback<Playback["watchLevel"]>(
    (name, watcher) => player.watchLevel(name, watcher),
    [player],
  );

  const forget = useCallback((): void => {
    player.forget();
  }, [player]);

  const connect = useCallback(() => player.connect(), [player]);

  const setLoop = useCallback(
    (range: LoopRange | null): void => {
      player.setLoop(range);
    },
    [player],
  );

  const sync = useCallback(
    async (stems: PlayableStem[], spare: string[]): Promise<void> => {
      setError(null);
      try {
        await (player.playing
          ? player.update(stems)
          : player.prepare(stems, spare));
      } catch (err) {
        setError(`Could not load the audio: ${String(err)}`);
      }
    },
    [player],
  );

  return {
    forget,
    connect,
    setLoop,
    sync,
    state,
    solos,
    error,
    play,
    replace,
    pause,
    stop,
    seek,
    setMute,
    solo,
    watch,
    watchLevel,
  };
}
