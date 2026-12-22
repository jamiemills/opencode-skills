import assert from "node:assert/strict";
import test from "node:test";
import { classifySchemaDiff } from "../lib/compatibility-runtime/index.mjs";

const object = (properties, extra = {}) => ({ type: "object", properties, ...extra });
const string = { type: "string" };
const number = { type: "number" };

test("properties named like metadata keywords are compared as properties", () => {
  for (const name of ["title", "description", "examples", "$comment"]) {
    const before = object({ [name]: string, id: string });
    assert.equal(classifySchemaDiff(before, object({ [name]: number, id: string })), "breaking");
    assert.equal(classifySchemaDiff(before, object({ id: string })), "breaking");
    assert.equal(classifySchemaDiff(object({ id: string }), before), "additive");
  }
});

test("metadata-like names survive below the root in names and in data values", () => {
  for (const wrap of [
    (schema) => object({ child: schema }),
    (schema) => object({}, { $defs: { title: schema } }),
    (schema) => object({ list: { type: "array", items: schema } }),
    (schema) => object({ choice: { anyOf: [schema] } }),
    (schema) => object({ map: { type: "object", additionalProperties: schema } }),
  ])
    assert.equal(
      classifySchemaDiff(wrap(object({ title: string })), wrap(object({ title: number }))),
      "breaking",
    );
  for (const keyword of ["const", "default"])
    assert.equal(
      classifySchemaDiff(
        object({ v: { [keyword]: { title: "a" } } }),
        object({ v: { [keyword]: { title: "b" } } }),
      ),
      "breaking",
    );
  assert.equal(
    classifySchemaDiff(
      object({ v: { enum: [{ description: "a" }] } }),
      object({ v: { enum: [{ description: "b" }] } }),
    ),
    "breaking",
  );
});

test("property names inherited from Object.prototype are not mistaken as present", () => {
  const plain = object({ id: string });
  const extended = object({ id: string, constructor: string });
  assert.equal(classifySchemaDiff(plain, extended), "additive");
  assert.equal(classifySchemaDiff(extended, plain), "breaking");
});

test("annotation keywords on schemas are still ignored", () => {
  const annotated = object(
    { id: { type: "string", title: "Id", description: "d", examples: ["x"], $comment: "c" } },
    { title: "Root", $defs: { a: { type: "string", title: "A" } } },
  );
  const bare = object({ id: string }, { $defs: { a: string } });
  assert.equal(classifySchemaDiff(annotated, bare), "same");
});
