/** Numbers with real units, as the screens show them (SPEC §5.1). */

export function formatDuration(totalSec: number): string {
  const sec = Math.round(totalSec);
  const h = Math.floor(sec / 3600);
  const m = Math.floor((sec % 3600) / 60);
  const s = String(sec % 60).padStart(2, "0");
  return h > 0 ? `${h}:${String(m).padStart(2, "0")}:${s}` : `${m}:${s}`;
}

/** How long a job still has, roughly: "about 2 min left". */
export function formatTimeLeft(sec: number): string {
  const whole = Math.max(1, Math.round(sec));
  return whole < 60
    ? `about ${String(whole)} sec left`
    : `about ${String(Math.round(whole / 60))} min left`;
}

export function formatLufs(lufs: number | null): string {
  return lufs === null ? "—" : `${lufs.toFixed(1)} LUFS`;
}

export function formatRate(hz: number): string {
  return `${String(hz / 1000)} kHz`;
}

export function formatChannels(channels: number): string {
  if (channels === 1) return "mono";
  return channels === 2 ? "stereo" : `${String(channels)} channels`;
}

/** A stem's id as a name: `no_drums` is "No drums" (§5.1: names a person reads). */
export function stemLabel(stem: string): string {
  const words = stem.replaceAll("_", " ");
  return words.charAt(0).toUpperCase() + words.slice(1);
}

/** "Dec 12, 2026". The app's words are English, so its dates are too. */
export function formatDate(ms: number): string {
  return new Intl.DateTimeFormat("en", { dateStyle: "medium" }).format(ms);
}

/** "Last saved today, 18:40", "Last saved Dec 13", with the year when it is another one. */
export function formatSaved(ms: number, now = Date.now()): string {
  const at = new Date(ms);
  const today = new Date(now);
  if (at.toDateString() === today.toDateString()) {
    const time = new Intl.DateTimeFormat("en", {
      hour: "2-digit",
      minute: "2-digit",
      hourCycle: "h23",
    }).format(at);
    return `Last saved today, ${time}`;
  }
  const day = new Intl.DateTimeFormat("en", {
    month: "short",
    day: "numeric",
    ...(at.getFullYear() !== today.getFullYear() && { year: "numeric" }),
  }).format(at);
  return `Last saved ${day}`;
}
