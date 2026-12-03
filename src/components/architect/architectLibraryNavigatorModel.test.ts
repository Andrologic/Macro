import { expect, it } from "bun:test";
import type { BlueprintSummary } from "../../services/ipc/architectLibrary";
import {
  archivedEntries, blueprintMenu, createMenu, libraryEntries, projectMenu,
} from "./architectLibraryNavigatorModel";

const blueprint = (id: string, name: string, extra: Partial<BlueprintSummary> = {}): BlueprintSummary =>
  ({ id, projectId: "p", name, revision: 1, origin: null, archived: false, conversationId: null, ...extra });

it("filters projects and blueprints by name, opens matching projects, and keeps archives apart", () => {
  const projects = [{ id: "p", name: "Mes systèmes" }, { id: "q", name: "Essais" }];
  const all: Record<string, BlueprintSummary[]> = {
    p: [blueprint("1", "Revue de code"), blueprint("2", "Veille"), blueprint("3", "Ancien", { archived: true })],
    q: [blueprint("4", "Revue rapide", { projectId: "q" })],
  };
  const of = (id: string) => all[id] ?? [];
  expect(libraryEntries(projects, of, "").map(entry => [entry.project.id, entry.blueprints.length, entry.matched])).toEqual([["p", 2, false], ["q", 1, false]]);
  const revue = libraryEntries(projects, of, " revue ");
  expect(revue.map(entry => [entry.project.id, entry.blueprints.map(item => item.id), entry.matched])).toEqual([["p", ["1"], true], ["q", ["4"], true]]);
  expect(libraryEntries(projects, of, "essais")[0].blueprints.map(item => item.id)).toEqual(["4"]);
  expect(libraryEntries(projects, of, "inconnu")).toEqual([]);
  expect(archivedEntries(projects, of, "").map(entry => entry.blueprint.id)).toEqual(["3"]);
  expect(archivedEntries(projects, of, "veille")).toEqual([]);
});

it("offers only what makes sense for each kind of entry", () => {
  expect(projectMenu().map(action => action.id)).toEqual(["newBlueprint", "importFile", "importFolder"]);
  expect(createMenu(false).map(action => action.id)).toEqual(["newProject"]);
  expect(createMenu(true).map(action => action.id)).toEqual(["newProject", "newBlueprint"]);
  expect(blueprintMenu({ archived: false }).map(action => action.id)).toEqual(["rename"]);
  expect(blueprintMenu({ archived: true })).toEqual([]);
});
