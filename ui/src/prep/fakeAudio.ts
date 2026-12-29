import { vi } from "vitest";

/** Enough of Web Audio for jsdom: records what was scheduled. */
export class FakeNode {
  connect = vi.fn();
  disconnect = vi.fn();
}
export class FakeSource extends FakeNode {
  start = vi.fn();
  stop = vi.fn();
  onended: (() => void) | null = null;
  buffer: unknown = null;
  loop = false;
  loopStart = 0;
  loopEnd = 0;
}
export class FakeGain extends FakeNode {
  gain = fakeParam(1);
}
function fakeParam(value: number) {
  return {
    value,
    setTargetAtTime: vi.fn(),
    setValueAtTime: vi.fn(),
    linearRampToValueAtTime: vi.fn(),
    cancelScheduledValues: vi.fn(),
  };
}
export class FakeFilter extends FakeNode {
  type = "";
  frequency = fakeParam(350);
  Q = fakeParam(1);
  /** A shelf's (the Hybrid Bus's tone). */
  gain = fakeParam(0);
}
export class FakePanner extends FakeNode {
  pan = fakeParam(0);
}
export class FakeMeter extends FakeNode {
  port: { onmessage: ((event: { data: unknown }) => void) | null } = {
    onmessage: null,
  };
  onprocessorerror: (() => void) | null = null;
  /** The parameters of the bus worklets (`mix`, `driveDb`); any name reads and writes a value. */
  parameters = {
    get: () => ({
      value: 0,
      cancelScheduledValues: vi.fn(),
      setValueAtTime: vi.fn(),
      linearRampToValueAtTime: vi.fn(),
    }),
  };
  constructor(
    context: FakeContext,
    readonly processor: string,
  ) {
    super();
    context.meters.push(this);
  }
}
export class FakeBuffer {
  readonly numberOfChannels: number;
  readonly length: number;
  readonly sampleRate: number;
  private readonly data: Float32Array[];
  constructor(options: {
    numberOfChannels: number;
    length: number;
    sampleRate: number;
  }) {
    this.numberOfChannels = options.numberOfChannels;
    this.length = options.length;
    this.sampleRate = options.sampleRate;
    this.data = Array.from(
      { length: options.numberOfChannels },
      () => new Float32Array(options.length),
    );
  }
  getChannelData(channel: number): Float32Array {
    return this.data[channel] as Float32Array;
  }
}
export const contexts: FakeContext[] = [];
export class FakeContext {
  currentTime = 2;
  destination = new FakeNode();
  gains: FakeGain[] = [];
  sources: FakeSource[] = [];
  meters: FakeMeter[] = [];
  audioWorklet = { addModule: vi.fn(() => Promise.resolve()) };
  resume = vi.fn(() => Promise.resolve());
  close = vi.fn(() => Promise.resolve());
  constructor(readonly options?: AudioContextOptions) {
    contexts.push(this);
    // What the app builds with `new`; `unstubAllGlobals` takes them away.
    vi.stubGlobal("AudioWorkletNode", FakeMeter);
    vi.stubGlobal("AudioBuffer", FakeBuffer);
  }
  createGain(): FakeGain {
    const gain = new FakeGain();
    this.gains.push(gain);
    return gain;
  }
  createDelay(): FakeNode & { delayTime: { value: number } } {
    return Object.assign(new FakeNode(), { delayTime: { value: 0 } });
  }
  createBiquadFilter(): FakeFilter {
    return new FakeFilter();
  }
  createChannelSplitter(): FakeNode {
    return new FakeNode();
  }
  createStereoPanner(): FakePanner {
    return new FakePanner();
  }
  createBuffer(channels: number, frames: number) {
    const data = Array.from(
      { length: channels },
      () => new Float32Array(frames),
    );
    return { length: frames, getChannelData: (c: number) => data[c] };
  }
  createBufferSource(): FakeSource {
    const source = new FakeSource();
    this.sources.push(source);
    return source;
  }
}
