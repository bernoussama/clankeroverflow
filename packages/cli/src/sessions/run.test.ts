import { describe, expect, it, vi } from "vitest";

import { spawnCapture } from "./run";

function fakeSpawn() {
  const child = { on: vi.fn(), unref: vi.fn() };
  const spawn = vi.fn(() => child);
  return {
    spawn: spawn as unknown as typeof import("node:child_process").spawn,
    child,
    calls: spawn,
  };
}

describe("spawnCapture", () => {
  it("starts a detached, unref'd capture child when enabled", () => {
    const f = fakeSpawn();
    expect(
      spawnCapture(
        { sessionsCapture: true },
        { spawn: f.spawn, execPath: "node", entry: "/x/index.mjs" },
      ),
    ).toBe(true);
    expect(f.calls).toHaveBeenCalledWith("node", ["/x/index.mjs", "capture"], {
      detached: true,
      stdio: "ignore",
    });
    expect(f.child.unref).toHaveBeenCalled();
  });

  it("asks the capture child to dream when due only when requested", () => {
    const f = fakeSpawn();
    spawnCapture(
      { sessionsCapture: true },
      { spawn: f.spawn, execPath: "node", entry: "/x/index.mjs", dream: true },
    );
    expect(f.calls.mock.calls[0]?.[1]).toEqual(["/x/index.mjs", "capture", "--dream-if-due"]);
  });

  it("does nothing when capture is off", () => {
    const f = fakeSpawn();
    expect(
      spawnCapture({ sessionsCapture: false }, { spawn: f.spawn, entry: "/x/index.mjs" }),
    ).toBe(false);
    expect(f.calls).not.toHaveBeenCalled();
  });
});
