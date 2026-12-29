import { invoke } from "@tauri-apps/api/core";
import { useCallback, useEffect, useMemo, useSyncExternalStore } from "react";

import {
  DocumentStore,
  type DocumentIo,
  type DocumentState,
  type Edit,
} from "./documentStore";
import { dialogOpen, letterOf, TEXT_FIELD } from "./keys";

export const documentIo: DocumentIo = {
  open: (projectId) => invoke("project_open", { projectId }),
  save: (doc) => invoke("project_save", { doc }),
};

export interface ProjectDocumentHandle extends DocumentState {
  /** See `DocumentStore.edit`. */
  edit: (change: Edit, gesture?: string) => void;
  undo: () => void;
  redo: () => void;
  /** Reads the document again, after the core wrote it. */
  reload: () => void;
  /** The store itself, for what the core writes on its own (the Drum Loop slot). */
  store: DocumentStore;
}

/** A project's document store, to outlive the screens that edit it and so keep its history. */
export function useDocumentStore(projectId: string): DocumentStore {
  return useMemo(() => new DocumentStore(projectId, documentIo), [projectId]);
}

/**
 * A project's document for the screen that edits it, with `⌘Z` / `⇧⌘Z` while it is mounted.
 * Given the `store` of a parent that stays mounted, the history survives this screen.
 */
export function useProjectDocument(
  projectId: string,
  kept?: DocumentStore,
): ProjectDocumentHandle {
  const own = useDocumentStore(projectId);
  const store = kept ?? own;
  const state = useSyncExternalStore(store.subscribe, store.snapshot);

  useEffect(() => {
    void store.load();
    const onKey = (event: KeyboardEvent): void => {
      if (!event.metaKey || event.ctrlKey || event.altKey) return;
      if (letterOf(event) !== "z" || dialogOpen()) return;
      const target = event.target instanceof Element ? event.target : null;
      // There ⌘Z already undoes typing.
      if (target?.closest(TEXT_FIELD)) return;
      event.preventDefault();
      if (event.shiftKey) store.redo();
      else store.undo();
    };
    window.addEventListener("keydown", onKey);
    return () => {
      window.removeEventListener("keydown", onKey);
      void store.flush();
    };
  }, [store]);

  const reload = useCallback(() => {
    void store.load();
  }, [store]);

  return {
    ...state,
    edit: (change, gesture) => {
      store.edit(change, gesture);
    },
    undo: () => {
      store.undo();
    },
    redo: () => {
      store.redo();
    },
    reload,
    store,
  };
}
