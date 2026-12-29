/**
 * The open project's `ProjectDocument` (SPEC §2.3, §4.5): edits are made in memory, undone and
 * redone as whole-document snapshots, and autosaved through the core 500 ms after the last one.
 */

import { APP_NAME } from "./appName";
import type { ProjectDocument } from "../../contracts/src/project";

const AUTOSAVE_MS = 500;
const RETRY_MS = 5000;
const SCHEMA_VERSION = 7;

/** `project_save`'s answer; refused when the core has written the document meanwhile. */
export type SaveReply =
  { saved: true; updatedAt: string } | { saved: false; doc: ProjectDocument };

export interface DocumentIo {
  open: (projectId: string) => Promise<ProjectDocument>;
  save: (doc: ProjectDocument) => Promise<SaveReply>;
}

export type Edit = (doc: ProjectDocument) => ProjectDocument;

/** One step of the history: the document to go back (or forward) to, and the edit between. */
interface Step {
  doc: ProjectDocument;
  edit: Edit;
  /** Set on the step of a drag, which later edits of the same drag join. */
  gesture?: string;
}

export interface DocumentState {
  doc: ProjectDocument | null;
  error: string | null;
  canUndo: boolean;
  canRedo: boolean;
}

/** JSON writes NaN and Infinity as `null`, which would damage the file without a word. */
function allNumbersFinite(doc: ProjectDocument): boolean {
  let finite = true;
  JSON.stringify(doc, (_key, value: unknown) => {
    if (typeof value === "number" && !Number.isFinite(value)) finite = false;
    return value;
  });
  return finite;
}

export class DocumentStore {
  private doc: ProjectDocument | null = null;
  private error: string | null = null;
  private past: Step[] = [];
  private future: Step[] = [];
  /** Edits the core has not confirmed yet, to be made again if it wrote meanwhile. */
  private unsaved: Edit[] = [];
  private dirty = false;
  private coreStep = false;
  private saving: Promise<void> | null = null;
  private timer: ReturnType<typeof setTimeout> | undefined;
  private readonly watchers = new Set<() => void>();
  private state: DocumentState = {
    doc: null,
    error: null,
    canUndo: false,
    canRedo: false,
  };

  constructor(
    private readonly projectId: string,
    private readonly io: DocumentIo,
  ) {}

  /** The same object until something changes (`useSyncExternalStore`). */
  readonly snapshot = (): DocumentState => this.state;

  readonly subscribe = (watcher: () => void): (() => void) => {
    this.watchers.add(watcher);
    return () => {
      this.watchers.delete(watcher);
    };
  };

  private emit(): void {
    this.state = {
      doc: this.doc,
      error: this.error,
      canUndo: this.past.length > 0,
      canRedo: this.future.length > 0,
    };
    this.watchers.forEach((watcher) => {
      watcher();
    });
  }

  /** Opens the document, or reads it again after the core wrote it (a prep run, a new tempo). */
  async load(): Promise<void> {
    await this.flush();
    try {
      const doc = await this.io.open(this.projectId);
      if ((doc.schemaVersion as number) !== SCHEMA_VERSION) {
        throw new Error(
          `This project was saved by a newer version of ${APP_NAME}.`,
        );
      }
      // Edits not saved yet go first; their save will be refused and bring this one.
      if (this.dirty) return;
      if (doc.updatedAt !== this.doc?.updatedAt) {
        const before = this.doc;
        if (this.coreStep && before) {
          this.past.push({ doc: before, edit: () => doc });
          this.future = [];
        } else {
          this.forgetHistory();
        }
        this.coreStep = false;
      }
      this.doc = doc;
      this.error = null;
    } catch (err) {
      this.error = String(err);
    }
    this.emit();
  }

  /**
   * The document as it is now, also after a write of the core that nobody has loaded: what is not
   * saved yet is saved first, or laid over it if it cannot be. The store and its history stay.
   */
  async current(): Promise<ProjectDocument> {
    await this.flush();
    const doc = await this.io.open(this.projectId);
    return this.unsaved.reduce((now, edit) => edit(now), doc);
  }

  /**
   * The next document the core writes is one undo step on top of the history, not its end: a drum
   * loop command is about to run. `cancelCoreWrite` if it turns out to write nothing.
   */
  expectCoreWrite(): void {
    this.coreStep = true;
  }

  cancelCoreWrite(): void {
    this.coreStep = false;
  }

  /**
   * `gesture` names a drag: its edits, each setting the same value anew, make one step of the
   * history.
   */
  edit(change: Edit, gesture?: string): void {
    if (!this.doc) return;
    const next = change(this.doc);
    if (!allNumbersFinite(next)) {
      this.error = "That value is not a number, so it was not applied.";
      this.emit();
      return;
    }
    const last = this.past.at(-1);
    if (gesture && last?.gesture === gesture && this.future.length === 0) {
      // The drag's earlier edit is overtaken: replaying the latest one does the same.
      last.edit = change;
      this.unsaved.pop();
    } else {
      this.past.push({ doc: this.doc, edit: change, gesture });
    }
    this.future = [];
    this.unsaved.push(change);
    this.show(next);
  }

  undo(): void {
    const step = this.past.pop();
    if (!step || !this.doc) return;
    this.future.push({ ...step, doc: this.doc });
    // ponytail: an undo of an edit that is already saved is not made again if the core wrote
    // meanwhile; replaying it would need per-field diffs.
    this.unsaved.pop();
    this.show({ ...step.doc, updatedAt: this.doc.updatedAt });
  }

  redo(): void {
    const step = this.future.pop();
    if (!step || !this.doc) return;
    this.past.push({ doc: this.doc, edit: step.edit });
    this.unsaved.push(step.edit);
    this.show({ ...step.doc, updatedAt: this.doc.updatedAt });
  }

  private show(doc: ProjectDocument): void {
    this.doc = doc;
    this.dirty = true;
    this.emit();
    clearTimeout(this.timer);
    this.timer = setTimeout(() => void this.flush(), AUTOSAVE_MS);
  }

  private forgetHistory(): void {
    this.past = [];
    this.future = [];
  }

  /** Saves now what is not saved yet. A failure is reported in `error` and tried again later. */
  flush(): Promise<void> {
    clearTimeout(this.timer);
    this.saving ??= this.save().finally(() => {
      this.saving = null;
    });
    return this.saving;
  }

  private async save(): Promise<void> {
    while (this.dirty && this.doc) {
      const sent = this.doc;
      const included = new Set(this.unsaved);
      let reply: SaveReply;
      try {
        reply = await this.io.save(sent);
      } catch (err) {
        this.error = `Could not save the project: ${String(err)}`;
        this.emit();
        this.timer = setTimeout(() => void this.flush(), RETRY_MS);
        return;
      }
      this.error = null;
      if (reply.saved) {
        this.unsaved = this.unsaved.filter((edit) => !included.has(edit));
        this.dirty = this.doc !== sent;
        this.doc = { ...this.doc, updatedAt: reply.updatedAt };
      } else {
        // Snapshots from before the core's write would undo it too.
        this.forgetHistory();
        this.doc = this.unsaved.reduce((doc, edit) => edit(doc), reply.doc);
        this.dirty = this.unsaved.length > 0;
      }
      this.emit();
    }
  }
}
