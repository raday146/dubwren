/**
 * Changes of the Hybrid Bus's values by JSON Pointer (SPEC §4.8.13): the user's own edits, which
 * go on the `touched` list, and the patch of an Auto-Match run. A pointer is relative to the
 * document's root, and a token under an array of objects with an `id` is that `id`. The engine's
 * `set_pointer` (hybrid_auto_match.py) is the reference.
 */

import type {
  AutoMatchRecord,
  ProjectDocument,
} from "../../../contracts/src/project";
import type { Edit } from "../documentStore";

type Scalar = number | string | boolean | null;

/** `fill` leaves the user's own values alone; `reset` replaces them too. */
export type MatchMode = "fill" | "reset";

/** What `hybrid_auto_match`'s `job://done` carries. */
export interface MatchResult {
  patch: Record<string, Scalar>;
  record: AutoMatchRecord;
}

/** A JSON Pointer to `tokens` (RFC 6901 escaping). */
export const pointer = (...tokens: string[]): string =>
  tokens
    .map((t) => `/${t.replaceAll("~", "~0").replaceAll("/", "~1")}`)
    .join("");

const tokensOf = (path: string): string[] =>
  path
    .split("/")
    .slice(1)
    .map((t) => t.replaceAll("~1", "/").replaceAll("~0", "~"));

const isObject = (node: unknown): node is Record<string, unknown> =>
  typeof node === "object" && node !== null && !Array.isArray(node);
const isIndex = (token: string): boolean => /^\d+$/.test(token);

/** Where `token` is in an array: the element with that `id`, else an index; −1 for neither. */
function indexIn(node: unknown[], token: string): number {
  const at = node.findIndex((item) => isObject(item) && item.id === token);
  return at < 0 && isIndex(token) ? Number(token) : at;
}

function put(node: unknown, tokens: string[], value: unknown): unknown {
  const [token, ...rest] = tokens;
  if (token === undefined) return value;
  if (Array.isArray(node)) {
    const items: unknown[] = [...node];
    const at = indexIn(items, token);
    if (at < 0) throw new Error(`There is no "${token}" in the project.`);
    // `null` at an index: the array ends before it.
    if (rest.length === 0 && value === null) return items.slice(0, at);
    while (items.length < at) items.push(null);
    items[at] = put(items[at], rest, value);
    return items;
  }
  if (isObject(node)) {
    return { ...node, [token]: put(node[token], rest, value) };
  }
  return put(isIndex(token) ? [] : {}, tokens, value);
}

/** `doc` with `value` at `path`; the objects and arrays on the way are made if they are missing. */
export function setPointer<T extends object>(
  doc: T,
  path: string,
  value: unknown,
): T {
  // The pointers name values of the document's own schema, which the core checks on every save.
  return put(doc, tokensOf(path), value) as T;
}

function getPointer(doc: object, path: string): unknown {
  return tokensOf(path).reduce<unknown>((node, token) => {
    if (Array.isArray(node)) return node[indexIn(node, token)];
    return isObject(node) ? node[token] : undefined;
  }, doc);
}

const setAll = (
  doc: ProjectDocument,
  values: Record<string, unknown>,
): ProjectDocument =>
  Object.entries(values).reduce(
    (now, [path, value]) => setPointer(now, path, value),
    doc,
  );

/** The user's edit: `values` by pointer, each now listed in `touched`. */
export function editValues(values: Record<string, unknown>): Edit {
  return (doc) => {
    if (!doc.hybridBus) return doc;
    return touch(setAll(doc, values), Object.keys(values));
  };
}

/** The user's say on whether a track goes through the bus. */
export function setMember(id: string, on: boolean): Edit {
  return (doc) => {
    // From the document it is made on: a loop loaded meanwhile stays a member.
    const others = doc.hybridBus?.members.filter((m) => m !== id) ?? [];
    return editValues({ "/hybridBus/members": on ? [...others, id] : others })(
      doc,
    );
  };
}

/** Lists `paths` as the user's own, so that Auto-Match leaves them alone. */
export function touch(doc: ProjectDocument, paths: string[]): ProjectDocument {
  const bus = doc.hybridBus;
  if (!bus) return doc;
  const touched = [...new Set([...bus.touched, ...paths])];
  return { ...doc, hybridBus: { ...bus, touched } };
}

/**
 * Whether the value at `path` is the one Auto-Match wrote (✦): the user has not edited it, and
 * nothing else has replaced it since, such as an "Auto-align" of the loop.
 */
export function setByMatch(doc: ProjectDocument, path: string): boolean {
  const values = doc.hybridBus?.autoMatch?.values ?? {};
  return (
    Object.hasOwn(values, path) &&
    getPointer(doc, path) === values[path] &&
    !doc.hybridBus?.touched.includes(path)
  );
}

/**
 * A finished run as one edit: its patch and its record. `started` is the document the run was
 * given. What has changed since is the user's (or another command's) and stays; so does the
 * loop's whole placement when any part of it did, as in the engine's own `fill` rule. What is
 * written leaves `touched`: after a `reset` it is Auto-Match's again. Nothing at all is written
 * when the run's key track is no longer the bus's.
 */
export function applyMatch(
  started: ProjectDocument,
  result: MatchResult,
): Edit {
  const { patch, record } = result;
  const key = started.hybridBus?.keyTrackId ?? null;
  return (doc) => {
    const bus = doc.hybridBus;
    if (!bus || key === null || bus.keyTrackId !== key) return doc;
    const before = started.hybridBus?.touched ?? [];
    const changed = (path: string): boolean =>
      getPointer(doc, path) !== getPointer(started, path) ||
      (bus.touched.includes(path) && !before.includes(path));
    const track = `${pointer("tracks", key)}/`;
    const moved = [
      `${track}offsetSec`,
      `${track}drumLoop/nudgeMs`,
      ...Object.keys(patch).filter((path) => path.startsWith(track)),
    ].some(changed);
    const values = Object.fromEntries(
      Object.entries(patch).filter(([path]) =>
        path.startsWith(track) ? !moved : !changed(path),
      ),
    );
    const next = setAll(doc, values);
    if (!next.hybridBus) return doc;
    return {
      ...next,
      hybridBus: {
        ...next.hybridBus,
        touched: bus.touched.filter((path) => !Object.hasOwn(values, path)),
        autoMatch: { ...record, values },
      },
    };
  };
}
