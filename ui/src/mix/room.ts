/**
 * The Hybrid Bus room in the live graph (SPEC §4.8.13), the twin of the engine's `room_send` and
 * `room_return`:
 *
 *   member's sat slot → send (sendDb) ─┐
 *                                      ├→ ConvolverNode (IR, normalize = false) → return → bus sum
 *   member's sat slot → send (sendDb) ─┘
 *
 * The IR has two channels and the input two, so the convolver does L⊛IR_L and R⊛IR_R (the engine
 * does the same). The IR is pre-normalized by `scripts/gen_ir.py`, which also embeds its samples
 * in `roomIrs.ts`: the interface's CSP lets it fetch no file. Sends come after the sat slot, so
 * every input carries D and the return arrives aligned (H4). A send that is `null` or missing, a
 * disabled room and a disabled bus all have gain 0: exactly nothing reaches the sum.
 */
import type { HybridBus } from "../../../contracts/src/project";
import { ramp, toGain } from "./params";
import { ROOM_IRS, type IrId } from "./roomIrs";

/** The generated IRs' sample rate; a `ConvolverNode` takes a buffer of its context's rate only. */
const IR_RATE = 44_100;

/** A send that is `null` or missing is silence. */
const sendGain = (db: number | null | undefined): number =>
  db == null ? 0 : toGain(db);

/** The IR as an `AudioBuffer`: planar float32 little-endian, left then right, in base64. */
function irBuffer(ctx: BaseAudioContext, id: IrId): AudioBuffer {
  const { frames, data } = ROOM_IRS[id];
  const bytes = Uint8Array.from(atob(data), (c) => c.charCodeAt(0));
  const planar = new Float32Array(bytes.buffer);
  const buffer = ctx.createBuffer(2, frames, IR_RATE);
  buffer.copyToChannel(planar.subarray(0, frames), 0);
  buffer.copyToChannel(planar.subarray(frames), 1);
  return buffer;
}

export class Room {
  /** Where the members' sends add up, before the convolver. */
  private readonly input: GainNode;
  /** After the convolvers: `returnDb`, and then the bus sum. */
  private readonly output: GainNode;
  private readonly irs = new Map<IrId, GainNode>();
  private readonly sends = new Map<string, GainNode>();
  /** Parameters that have a value already: the first one is set outright, the rest ramp. */
  private readonly placed = new WeakSet<AudioParam>();
  private rateReported = false;

  constructor(
    private readonly ctx: BaseAudioContext,
    into: AudioNode,
  ) {
    this.input = ctx.createGain();
    this.input.channelCount = 2;
    this.input.channelCountMode = "explicit";
    this.output = ctx.createGain();
    this.output.gain.value = 0;
    this.output.connect(into);
  }

  /** A member's sat slot starts feeding the room, silently until `apply`. */
  attach(id: string, from: AudioNode): void {
    if (this.sends.has(id)) return;
    const send = this.ctx.createGain();
    send.gain.value = 0;
    from.connect(send);
    send.connect(this.input);
    this.sends.set(id, send);
  }

  /** Brings the room onto `bus`; `null`, no bus yet, is the room off. */
  apply(bus: HybridBus | null): void {
    const on = bus?.enabled === true && bus.room.enabled;
    const room = on ? bus.room : null;
    this.put(this.output.gain, room ? toGain(room.returnDb) : 0);
    for (const [id, send] of this.sends) {
      const sending = room && bus?.members.includes(id) === true;
      this.put(send.gain, sending ? sendGain(room.sends[id]) : 0);
    }
    if (room) this.convolver(room.irId);
    for (const [id, gain] of this.irs) {
      this.put(gain.gain, room?.irId === id ? 1 : 0);
    }
  }

  /** The IR's convolver, built the first time it is wanted (a buffer is set once). */
  private convolver(id: IrId): void {
    if (this.irs.has(id)) return;
    if (this.ctx.sampleRate !== IR_RATE) {
      // The engine's render has the room; this graph would not: say so, once.
      if (!this.rateReported) {
        this.rateReported = true;
        console.error(
          `The room has no sound: its IRs are ${String(IR_RATE)} Hz and this context runs at ${String(this.ctx.sampleRate)} Hz.`,
        );
      }
      return;
    }
    const convolver = this.ctx.createConvolver();
    convolver.normalize = false; // before the buffer: the IR is pre-normalized
    convolver.buffer = irBuffer(this.ctx, id);
    const gain = this.ctx.createGain();
    gain.gain.value = 0;
    this.input.connect(convolver);
    convolver.connect(gain);
    gain.connect(this.output);
    this.irs.set(id, gain);
  }

  /** The value outright the first time, then a ramp that ends exactly on it. */
  private put(param: AudioParam, value: number): void {
    ramp(this.ctx, param, value, !this.placed.has(param));
    this.placed.add(param);
  }
}
