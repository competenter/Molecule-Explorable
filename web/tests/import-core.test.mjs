import assert from "node:assert/strict";
import test from "node:test";
import { IMPORT_MAX, LEGACY_EXPORT_SNIPPET, parseImportText } from "../import-core.mjs";

test("plain text: one SMILES per line with an optional name, comments and blanks ignored", () => {
  const { items, errors } = parseImportText("# my molecules\nCCO Ethanol\n\nc1ccccc1,Benzene ring\nCC(=O)O\n");
  assert.deepEqual(errors, []);
  assert.deepEqual(items.map((i) => [i.smiles, i.displayName]), [["CCO", "Ethanol"], ["c1ccccc1", "Benzene ring"], ["CC(=O)O", "Imported molecule 3"]]);
  assert.ok(items.every((i) => i.seed === 61453 && i.minimize === true));
});

test("JSON from the previous site's listing and from this app's export both parse, keeping seed and minimise", () => {
  const legacy = JSON.stringify({ molecules: [{ smiles: "CCN", displayName: "Ethylamine", seed: 7, minimize: false }, { canonicalSmiles: "CCO", displayName: "Ethanol" }] });
  const { items, errors } = parseImportText(legacy);
  assert.deepEqual(errors, []);
  assert.deepEqual(items[0], { smiles: "CCN", displayName: "Ethylamine", seed: 7, minimize: false });
  assert.equal(items[1].smiles, "CCO");
  const exported = parseImportText(JSON.stringify({ format: "molecule-export/v1", molecules: [{ smiles: "CC", displayName: "Ethane", seed: -1, minimize: true, createdAt: "x" }] }));
  assert.equal(exported.items[0].seed, -1);
  assert.equal(parseImportText(JSON.stringify([{ smiles: "C" }])).items.length, 1);
});

test("bad input is reported, never guessed at", () => {
  assert.match(parseImportText("").errors[0], /Paste/);
  assert.match(parseImportText("{oops").errors[0], /could not be parsed/);
  assert.match(parseImportText('{"x":1}').errors[0], /molecules/);
  assert.match(parseImportText('{"molecules":[{"displayName":"no smiles"}, 5]}').errors.join(" "), /no SMILES/);
  assert.equal(parseImportText("C\u0007C name").items.length, 0);
  const many = parseImportText(Array.from({ length: IMPORT_MAX + 3 }, () => "C").join("\n"));
  assert.equal(many.items.length, IMPORT_MAX); assert.match(many.errors[0], /At most 25/);
});

test("the legacy export snippet only reads the user's own collection from the same origin", () => {
  assert.ok(LEGACY_EXPORT_SNIPPET.includes('"/api/v1/user-molecules"'));
  assert.ok(LEGACY_EXPORT_SNIPPET.includes('credentials:"same-origin"'));
  assert.ok(!/https?:\/\//.test(LEGACY_EXPORT_SNIPPET), "no hard-coded hosts, nothing is sent anywhere");
  assert.ok(!/method:/i.test(LEGACY_EXPORT_SNIPPET), "read-only: GET requests only");
  assert.ok(LEGACY_EXPORT_SNIPPET.includes("copy("));
});
