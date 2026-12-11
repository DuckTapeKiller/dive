"use strict";
// Writes every call that Dive's tests make to one unit's exported functions
// to a JSONL file, in the format `rust-anything record --inputs` reads.
//
// rust-anything's own `record --from-tests` captures nothing from Dive: it
// rebinds exported function declarations after the file has run, and Dive's
// modules have already copied them into `module.exports = { ... }` by then.
// This hook wraps the exports object itself as the module is loaded.
//
//   NODE_OPTIONS="--require $PWD/rust/record/capture-calls.cjs" \
//   DIVE_CAPTURE_UNIT="$PWD/slash_commands.js" DIVE_CAPTURE_OUT="$PWD/calls.jsonl" \
//   node --test test/slash_commands.test.js
const Module = require("module");
const fs = require("fs");
const path = require("path");

const unit =
  process.env.DIVE_CAPTURE_UNIT && path.resolve(process.env.DIVE_CAPTURE_UNIT);
const out = process.env.DIVE_CAPTURE_OUT;

class Skip extends Error {}

// A value as the recording writes it; throws Skip for what a recording cannot hold.
function encode(value, open = new Set()) {
  if (value === undefined) return { $undefined: true };
  if (value === null || typeof value === "string" || typeof value === "boolean")
    return value;
  if (typeof value === "number") {
    if (Number.isNaN(value)) return { $num: "NaN" };
    if (value === Infinity) return { $num: "Infinity" };
    if (value === -Infinity) return { $num: "-Infinity" };
    if (Object.is(value, -0)) return { $num: "-0" };
    return value;
  }
  if (typeof value !== "object") throw new Skip();
  const proto = Object.getPrototypeOf(value);
  if (!Array.isArray(value) && proto !== Object.prototype && proto !== null)
    throw new Skip();
  if (open.has(value)) throw new Skip();
  open.add(value);
  let result;
  if (Array.isArray(value)) {
    result = value.map((item) => encode(item, open));
  } else {
    result = {};
    for (const key of Object.keys(value))
      result[key] = encode(value[key], open);
    const keys = Object.keys(result);
    if (keys.length === 1 && keys[0].startsWith("$"))
      result = { $object: result };
  }
  open.delete(value);
  return result;
}

if (unit && out) {
  const load = Module._load;
  const wrapped = new WeakSet();
  Module._load = function (request, parent, isMain) {
    const exported = load.apply(this, arguments);
    if (!exported || typeof exported !== "object" || wrapped.has(exported))
      return exported;
    let file;
    try {
      file = Module._resolveFilename(request, parent, isMain);
    } catch (_error) {
      return exported;
    }
    if (file !== unit) return exported;
    wrapped.add(exported);
    for (const name of Object.keys(exported)) {
      const original = exported[name];
      if (typeof original !== "function") continue;
      const recorder = function (...args) {
        try {
          const line = JSON.stringify({
            fn: name,
            args: args.map((arg) => encode(arg)),
          });
          fs.appendFileSync(out, line + "\n");
        } catch (error) {
          if (!(error instanceof Skip)) throw error;
        }
        return original.apply(this, args);
      };
      exported[name] = Object.assign(recorder, original);
    }
    return exported;
  };
}
