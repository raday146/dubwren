/** A drag is one step of the history, however many edits it makes. */
import { expect, it, vi } from "vitest";

import type { ProjectDocument } from "../../contracts/src/project";
import { DocumentStore, type DocumentIo } from "./documentStore";

const named =
  (name: string) =>
  (doc: ProjectDocument): ProjectDocument => ({ ...doc, name });

async function opened() {
  const save = vi.fn<DocumentIo["save"]>(() =>
    Promise.resolve({ saved: true, updatedAt: "r1" }),
  );
  const store = new DocumentStore("p", {
    open: () =>
      Promise.resolve({
        schemaVersion: 7,
        name: "start",
        updatedAt: "r0",
      } as ProjectDocument),
    save,
  });
  await store.load();
  return { store, save, name: () => store.snapshot().doc?.name };
}

it("undoes a whole gesture at once, and redoes it", async () => {
  const { store, name, save } = await opened();
  store.edit(named("a"), "drag-1");
  store.edit(named("b"), "drag-1");
  store.edit(named("c"), "drag-1");
  store.undo();
  expect(name()).toBe("start");
  store.redo();
  expect(name()).toBe("c");
  await store.flush();
  expect(save).toHaveBeenLastCalledWith(expect.objectContaining({ name: "c" }));
});

it("keeps separate gestures and plain edits apart", async () => {
  const { store, name } = await opened();
  store.edit(named("a"), "drag-1");
  store.edit(named("b"), "drag-2");
  store.edit(named("c"));
  store.edit(named("d"));
  for (const back of ["c", "b", "a", "start"]) {
    store.undo();
    expect(name()).toBe(back);
  }
});

it("starts a new step for a gesture that goes on after an undo", async () => {
  const { store, name } = await opened();
  store.edit(named("a"));
  store.edit(named("b"), "drag-1");
  store.undo();
  store.edit(named("c"), "drag-1");
  store.undo();
  expect(name()).toBe("a");
});
