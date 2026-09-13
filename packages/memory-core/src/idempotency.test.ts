import { describe, expect, test } from "vitest";

import {
  decideReplay,
  canonicalize,
  isOperationId,
  payloadHash,
} from "./idempotency";

describe("operation idempotency", () => {
  test("canonicalization is key-order and undefined-insensitive", () => {
    expect(canonicalize({ b: 1, a: 2 })).toBe(canonicalize({ a: 2, b: 1 }));
    expect(canonicalize({ a: 1, z: undefined })).toBe(canonicalize({ a: 1 }));
    expect(canonicalize([3, { d: 1, c: 2 }])).toBe(canonicalize([3, { c: 2, d: 1 }]));
  });

  test("identical payload replays; different payload conflicts", () => {
    const stored = { hash: payloadHash({ title: "t", content: { a: 1 } }) };
    expect(decideReplay(stored, { content: { a: 1 }, title: "t" })).toEqual({ action: "replay" });
    const decision = decideReplay(stored, { title: "changed", content: { a: 1 } });
    expect(decision.action).toBe("conflict");
    expect(decideReplay(undefined, { title: "t" })).toEqual({ action: "process" });
  });

  test("operation IDs are conservative", () => {
    expect(isOperationId("op_" + "a".repeat(16))).toBe(true);
    expect(isOperationId("has space")).toBe(false);
    expect(isOperationId("short")).toBe(false);
  });
});
