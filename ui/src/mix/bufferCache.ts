/**
 * Decoded audio by URL, within a memory budget: files are read one at a time, the pinned
 * ones (what each track plays) are always kept, and the rest go least recently used first. A
 * dropped buffer is written again for the next file of its shape: WebKit frees one long after it
 * is dropped, and a new one beside it goes over the limit. For the same reason a project's screens
 * share one cache: each of them pins what it plays.
 */

import { loadWav, type Allocate } from "./wav";

/** All decoded audio together, in bytes. */
export const BUDGET = 1e9;

export type Loader = typeof loadWav;

/** Not tied to a context, so that every screen's player can play it. */
const newBuffer: Allocate = (numberOfChannels, length, sampleRate) =>
  new AudioBuffer({ numberOfChannels, length, sampleRate });

export class BufferCache {
  /** Oldest use first. */
  private readonly entries = new Map<
    string,
    { buffer: AudioBuffer; bytes: number }
  >();
  /** By who plays them. */
  private readonly pins = new Map<object, ReadonlySet<string>>();
  /** Files that nobody will ask for again. */
  private readonly retired = new Set<string>();
  private queue: Promise<unknown> = Promise.resolve();
  /** Bumped by `clear`, so that a load under way is not kept. */
  private generation = 0;
  private readonly load: Loader;
  private readonly budget: number;
  /** Told how many bytes are held, whenever that changes. */
  onSize: (bytes: number) => void;
  bytes = 0;

  constructor(
    private readonly create: Allocate = newBuffer,
    {
      load = loadWav,
      budget = BUDGET,
      onSize = () => undefined,
    }: {
      load?: Loader;
      budget?: number;
      onSize?: (bytes: number) => void;
    } = {},
  ) {
    this.load = load;
    this.budget = budget;
    this.onSize = onSize;
  }

  /**
   * These, and what other owners pinned, are never dropped, whatever the budget. Anything
   * sounding has to be among them.
   */
  pin(urls: Iterable<string>, owner: object = this): void {
    this.pins.set(owner, new Set(urls));
  }

  /** What `owner` pinned may go now; it stays until the room is needed. */
  unpin(owner: object): void {
    this.pins.delete(owner);
  }

  /** No use after this: the next file of its shape takes its buffer, once nobody pins it. */
  retire(url: string): void {
    this.retired.add(url);
  }

  /** The decoded file, reading it first if need be and dropping others to make room. */
  readonly get = async (url: string): Promise<AudioBuffer> => {
    const buffer = await this.read(url, true);
    if (!buffer) throw new Error("Could not read the audio.");
    return buffer;
  };

  /** Reads a file ahead of its use, only if it fits beside what is kept already. */
  readonly preload = async (url: string): Promise<void> => {
    await this.read(url, false);
  };

  clear(): void {
    this.generation++;
    this.entries.clear();
    this.retired.clear();
    this.resize(-this.bytes);
  }

  private resize(by: number): void {
    this.bytes += by;
    this.onSize(this.bytes);
  }

  /** Drops what is retired, and makes room for `needed` bytes, handing back what it dropped. */
  private drop(needed: number): AudioBuffer[] {
    const dropped: AudioBuffer[] = [];
    const pinned = new Set([...this.pins.values()].flatMap((p) => [...p]));
    const oldest = [...this.entries];
    const gone = oldest.filter(([url]) => this.retired.has(url));
    const rest = oldest.filter(([url]) => !this.retired.has(url));
    for (const [url, entry] of [...gone, ...rest]) {
      if (pinned.has(url)) continue;
      const fits = this.bytes + needed <= this.budget;
      if (fits && !this.retired.has(url)) break;
      this.entries.delete(url);
      this.retired.delete(url);
      this.resize(-entry.bytes);
      dropped.push(entry.buffer);
    }
    return dropped;
  }

  private read(url: string, evict: boolean): Promise<AudioBuffer | null> {
    const generation = this.generation;
    const task = async (): Promise<AudioBuffer | null> => {
      const held = this.entries.get(url);
      if (held) {
        this.entries.delete(url);
        this.entries.set(url, held);
        this.retired.delete(url); // asked for again after all
        return held.buffer;
      }
      let bytes = 0;
      const buffer = await this.load(url, (channels, frames, rate) => {
        bytes = channels * frames * 4;
        if (!evict && this.bytes + bytes > this.budget) return null;
        const reused = (evict ? this.drop(bytes) : []).find(
          (old) =>
            old.numberOfChannels === channels &&
            old.length === frames &&
            old.sampleRate === rate,
        );
        return reused ?? this.create(channels, frames, rate);
      });
      if (buffer && generation === this.generation) {
        this.entries.set(url, { buffer, bytes });
        this.resize(bytes);
      }
      return buffer;
    };
    const result = this.queue.then(task);
    this.queue = result.catch(() => undefined);
    return result;
  }
}
