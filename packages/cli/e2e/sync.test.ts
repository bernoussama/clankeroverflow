import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";

import { afterAll, beforeAll, beforeEach, describe, expect, test } from "vitest";

import { git, startService, type Machine, type Service } from "./harness";

/** SYNC_SEEDS=5-40 runs a longer random soak. */
const [firstSeed = 1, lastSeed = 4] = (process.env.SYNC_SEEDS ?? "1-4").split("-").map(Number);
const seeds = Array.from({ length: lastSeed - firstSeed + 1 }, (_, i) => firstSeed + i);

describe("memory across machines", { timeout: 60_000 }, () => {
  let service: Service;
  let laptop: Machine;
  let desktop: Machine;
  let round = 0;

  beforeAll(async () => {
    service = await startService();
  }, 120_000);
  afterAll(() => service?.stop());

  // Every test gets a new user with two machines.
  beforeEach(async () => {
    round += 1;
    const user = await service.person(`user-${round}`);
    laptop = await service.machine(user, `laptop-${round}`);
    desktop = await service.machine(user, `desktop-${round}`);
  });

  /** Every machine ends up with exactly what the server has. */
  async function converged(...machines: Machine[]) {
    // A push can fail once more here, so repeat until nothing is waiting.
    for (let round = 0, waiting = 1; waiting > 0; round++) {
      expect(round).toBeLessThan(5);
      waiting = 0;
      for (const machine of machines) waiting += (await machine.sync()).remaining;
    }
    const views = [];
    for (const machine of machines) {
      const { remaining } = await machine.sync();
      expect(remaining).toBe(0);
      views.push(machine.mirror());
    }
    const { rows } = await service.pool.query(
      `SELECT k.id, k.title, k.status, k.current_revision AS revision, r.content
         FROM knowledge k JOIN knowledge_revision r
           ON r.knowledge_id = k.id AND r.revision = k.current_revision
         JOIN api_key a ON a.workspace_id = k.workspace_id AND a.name LIKE $1
        WHERE k.deleted_at IS NULL ORDER BY k.id COLLATE "C"`,
      [`laptop-${round}`],
    );
    for (const view of views) expect(view.map(text)).toEqual(rows.map(text));
    return views[0]!;
  }
  const text = (note: Record<string, unknown>) => {
    const content = typeof note.content === "string" ? note.content : JSON.stringify(note.content);
    return { ...note, content: note.status === "retracted" ? "" : content.replace(/^"|"$/g, "") };
  };

  test("a note saved on one machine is readable in full on another, even offline", async () => {
    const { id } = await (await laptop.agent()).remember("raise the pool to 20");
    await desktop.sync();
    desktop.offline();
    const note = await (await desktop.agent()).get(id);
    expect(note.content).toBe("raise the pool to 20");
  });

  test("two agents editing the same revision: one wins, the other is told and can merge", async () => {
    const a = await laptop.agent();
    const b = await desktop.agent();
    const { id } = await a.remember("v1");
    await Promise.all([a.get(id), b.get(id)]);
    const results = await Promise.allSettled([a.revise(id, "from a"), b.revise(id, "from b")]);
    expect(results.map((r) => r.status).sort()).toEqual(["fulfilled", "rejected"]);
    const [loser, mine] = results[0]!.status === "rejected" ? [a, "from a"] : [b, "from b"];
    const refused = results.find((r) => r.status === "rejected") as PromiseRejectedResult;
    expect(String(refused.reason)).toMatch(/changed since you read it/);

    const theirs = await loser.get(id);
    await loser.revise(id, `${theirs.content} + ${mine}`);
    const [note] = await converged(laptop, desktop);
    expect(note).toMatchObject({ revision: 3 });
    expect(note!.content).toMatch(/from a/);
    expect(note!.content).toMatch(/from b/);
  });

  test("four agent processes on two machines edit one note at once without losing a line", async () => {
    const { id } = await (await laptop.agent()).remember("log");
    const agents = await Promise.all(
      [laptop, laptop, desktop, desktop].map((m) => m.agent(undefined, { process: true })),
    );
    const lines = agents.flatMap((_, n) => [0, 1, 2].map((i) => `agent${n}-line${i}`));
    await Promise.all(
      agents.map(async (agent, n) => {
        for (const line of lines.filter((l) => l.startsWith(`agent${n}-`))) {
          for (;;) {
            const { content } = await agent.get(id);
            try {
              await agent.revise(id, `${content} ${line}`);
              break;
            } catch (error) {
              expect(String(error)).toMatch(/changed since you read it/);
            }
          }
        }
      }),
    );
    const { rows } = await service.pool.query(
      "SELECT title, revision FROM knowledge_revision WHERE knowledge_id = $1 ORDER BY revision DESC",
      [id],
    );
    expect(rows).toHaveLength(1 + lines.length);
    expect(rows[0].title.split(" ").sort()).toEqual(["log", ...lines].sort());
  });

  test("two agents on one offline machine cannot overwrite each other either", async () => {
    const a = await laptop.agent();
    const b = await laptop.agent();
    const { id } = await a.remember("v1");
    laptop.offline();
    await a.get(id);
    await b.get(id);
    await a.revise(id, "from a");
    await expect(b.revise(id, "from b")).rejects.toThrow(/changed since you read it/);
    await b.get(id);
    await b.revise(id, "from a and b");
    laptop.online();
    const notes = await converged(laptop, desktop);
    expect(notes).toMatchObject([{ revision: 3, title: "from a and b" }]);
  });

  test("a chain of offline edits lands in order, with nothing lost", async () => {
    laptop.offline();
    const a = await laptop.agent();
    const { id } = await a.remember("v1");
    await a.revise(id, "v2");
    await a.revise(id, "v3");
    await a.call("record_memory_outcome", {
      memory_id: id,
      episode_id: "e1",
      outcome: "decisive",
      applied_summary: "applied v3",
      verification_evidence: "tests pass",
    });
    laptop.online();
    const [note] = await converged(laptop, desktop);
    expect(note).toMatchObject({ title: "v3", revision: 3 });
    const { rows } = await service.pool.query(
      `SELECT r.revision, r.title, (SELECT count(*)::int FROM knowledge_use u WHERE u.revision_id = r.id) AS uses
         FROM knowledge_revision r WHERE r.knowledge_id = $1 ORDER BY 1`,
      [note!.id],
    );
    expect(rows).toEqual([
      { revision: 1, title: "v1", uses: 0 },
      { revision: 2, title: "v2", uses: 0 },
      { revision: 3, title: "v3", uses: 1 },
    ]);
  });

  test("starting an agent sends what was saved offline and fetches the rest", async () => {
    const { id } = await (await desktop.agent()).remember("from the desktop");
    laptop.offline();
    await (await laptop.agent()).remember("from a plane");
    laptop.online();
    const agent = await laptop.agent(undefined, { process: true });
    await expect
      .poll(
        () =>
          laptop
            .mirror()
            .filter((note) => note.id)
            .map((note) => note.title),
        { timeout: 20_000 },
      )
      .toHaveLength(2);
    expect(await (await desktop.agent()).search("plane")).toHaveLength(1);
    laptop.offline();
    expect((await (await laptop.agent()).get(id)).content).toBe("from the desktop");
    expect((await agent.get(id)).content).toBe("from the desktop");
  });

  test("offline edits that conflict become one linked copy; neither text is lost", async () => {
    const a = await laptop.agent();
    const b = await desktop.agent();
    const { id } = await a.remember("v1");
    await desktop.sync();
    desktop.offline();
    await b.get(id);
    await b.revise(id, "offline 1");
    await b.revise(id, "offline 2");
    await a.revise(id, "online");
    desktop.online();

    const { warnings } = await desktop.sync();
    expect(warnings.join()).toMatch(/revised elsewhere/);
    const notes = await converged(laptop, desktop);
    expect(notes.map((n) => n.title).sort()).toEqual(["offline 2 (conflicting edit)", "online"]);
    const copy = notes.find((n) => n.title !== "online")!;
    // Anyone reading either note sees the other.
    for (const read of [await a.get(id), await a.get(copy.id)])
      expect(read.links).toMatchObject([
        { linkType: "conflicts_with", fromKnowledgeId: copy.id, toKnowledgeId: id },
      ]);
  });

  test("a conflict is also kept when the newer text was pulled before the edit was sent", async () => {
    const a = await laptop.agent();
    const b = await desktop.agent();
    const { id } = await a.remember("v1");
    await desktop.sync();
    desktop.offline();
    await b.get(id);
    await b.revise(id, "offline");
    await a.revise(id, "online");
    desktop.online();
    const { createKnowledgeBackend } = await import("../src/mcp/knowledge");
    const puller = createKnowledgeBackend(desktop.config(), "remote");
    await puller.sync!({ limit: 100 });
    puller.close?.();
    await b.revise(id, "offline, continued").catch(() => {});
    const notes = await converged(laptop, desktop);
    expect(notes.map((n) => n.title)).toContain("online");
    expect(notes.some((n) => n.title.startsWith("offline"))).toBe(true);
  });

  test("an offline edit made before a retraction does not bring the note back", async () => {
    const a = await laptop.agent();
    const b = await desktop.agent();
    const { id } = await a.remember("wrong advice");
    await desktop.sync();
    desktop.offline();
    await b.get(id);
    await b.revise(id, "wrong advice, reworded");
    await a.call("retract_memory", { memory_id: id });
    desktop.online();
    const { warnings } = await desktop.sync();
    expect(warnings.join()).toMatch(/was retracted/);
    expect(await converged(laptop, desktop)).toMatchObject([{ status: "retracted" }]);
    for (const machine of [laptop, desktop]) {
      expect(await (await machine.agent()).search("advice")).toEqual([]);
      machine.offline();
      expect(await (await machine.agent()).search("advice")).toEqual([]);
    }
  });

  test("a write whose reply was lost is applied once", async () => {
    const a = await laptop.agent();
    laptop.loseReplyTo("knowledge.remember");
    const { id } = await a.remember("v1");
    await laptop.sync();
    laptop.loseReplyTo("knowledge.revise");
    await a.get(id);
    await a.revise(id, "v2");
    laptop.loseReplyTo("knowledge.recordUse");
    await a.call("record_memory_outcome", {
      memory_id: id,
      episode_id: "e1",
      outcome: "partial",
      applied_summary: "applied",
      verification_evidence: "ok",
    });
    const notes = await converged(laptop, desktop);
    expect(notes).toMatchObject([{ title: "v2", revision: 2 }]);
    const { rows } = await service.pool.query(
      "SELECT count(*)::int AS n FROM knowledge_use WHERE knowledge_id = $1",
      [notes[0]!.id],
    );
    expect(rows).toEqual([{ n: 1 }]);
  });

  test("a report about text that was replaced since does not quarantine the new text", async () => {
    const a = await laptop.agent();
    const b = await desktop.agent();
    const { id } = await a.remember("wrong");
    await desktop.sync();
    desktop.offline();
    await b.get(id);
    await b.call("record_memory_outcome", {
      memory_id: id,
      episode_id: "e1",
      conflict: true,
      conflict_reason: "did not work",
    });
    await a.revise(id, "corrected");
    desktop.online();
    expect(await converged(laptop, desktop)).toMatchObject([
      { title: "corrected", status: "provisional" },
    ]);
  });

  describe("code anchors", () => {
    /** One repository, cloned on both machines under different spellings of its URL. */
    function clones() {
      const upstream = join(service.root, `upstream-${round}`);
      mkdirSync(join(upstream, "src"), { recursive: true });
      git(upstream, "init", "-q", "-b", "main");
      writeFileSync(
        join(upstream, "src/pool.ts"),
        "export const size = 20;\nexport const a = 1;\n",
      );
      git(upstream, "add", ".");
      git(upstream, "commit", "-qm", "init");
      return {
        upstream,
        a: laptop.clone("work", upstream, `git@github.com:acme/app-${round}.git`),
        b: desktop.clone("elsewhere", upstream, `https://github.com/acme/app-${round}`),
      };
    }

    test("a note goes stale on every machine as the code change reaches it", async () => {
      const { upstream, a, b } = clones();
      const { id } = await (
        await laptop.agent(a)
      ).remember("pool size is 20", {
        files: [join(a, "src/pool.ts")],
      });
      const reader = await desktop.agent(b);
      expect((await reader.get(id)).item.codeChanged).toBe(false);

      writeFileSync(join(upstream, "src/pool.ts"), "export const size = 50;\n");
      git(upstream, "commit", "-qam", "bigger pool");
      // Not pulled yet: on this machine the note still describes the code.
      expect((await reader.get(id)).item.codeChanged).toBe(false);
      git(b, "pull", "-q", upstream, "main");
      expect((await reader.get(id)).item.codeChanged).toBe(true);
      expect((await reader.search("pool"))[0]).toMatchObject({ id, codeChanged: true });

      // The desktop agent corrects it against the new code; the laptop is behind.
      await reader.revise(id, "pool size is 50", { files: ["src/pool.ts"] });
      const writer = await laptop.agent(a);
      expect((await writer.get(id)).item.codeChanged).toBe(true);
      git(a, "pull", "-q", upstream, "main");
      const fresh = await writer.get(id);
      expect(fresh).toMatchObject({ content: "pool size is 50", item: { codeChanged: false } });
    });

    test("renames and line endings do not make a note stale, offline included", async () => {
      const { upstream, a, b } = clones();
      const { id } = await (
        await laptop.agent(a)
      ).remember("pool size is 20", {
        files: ["src/pool.ts"],
      });
      git(upstream, "mv", "src/pool.ts", "src/database-pool.ts");
      git(upstream, "commit", "-qm", "rename");
      git(b, "pull", "-q", upstream, "main");
      const file = join(b, "src/database-pool.ts");
      writeFileSync(file, readFileSync(file, "utf8").replaceAll("\n", "\r\n"));
      await desktop.sync();
      desktop.offline();
      const reader = await desktop.agent(b);
      expect((await reader.get(id)).item.codeChanged).toBe(false);
      writeFileSync(file, "export const size = 1;\n");
      expect((await reader.get(id)).item.codeChanged).toBe(true);
    });
  });

  describe("teams", () => {
    test("members share a workspace, others see nothing, and removal takes effect at once", async () => {
      const owner = await service.person(`owner-${round}`);
      const member = await service.person(`member-${round}`);
      const outsider = await service.person(`outsider-${round}`);
      const team = await owner.workspace.create({ name: "Acme" });
      const { code } = await owner.workspace.invite({ workspaceId: team.id });
      await member.workspace.join({ code });
      await expect(outsider.workspace.join({ code })).rejects.toMatchObject({ code: "NOT_FOUND" });
      await expect(
        outsider.workspace.createKey({ name: "x", workspaceId: team.id }),
      ).rejects.toMatchObject({ code: "NOT_FOUND" });
      await expect(member.workspace.invite({ workspaceId: team.id })).rejects.toMatchObject({
        code: "FORBIDDEN",
      });

      const a = await (await service.machine(owner, `owner-pc-${round}`)).agent();
      const memberPc = await service.machine(member, `member-pc-${round}`);
      const b = await memberPc.agent();
      const c = await (await service.machine(outsider, `outsider-pc-${round}`)).agent();

      const { id } = await a.remember("team secret handshake");
      expect((await b.get(id)).content).toBe("team secret handshake");
      await b.revise(id, "team handshake, corrected by the member");
      expect((await a.get(id)).item.currentRevision).toBe(2);
      expect(await c.search("handshake")).toEqual([]);
      await expect(c.get(id)).rejects.toThrow();
      await expect(c.revise(id, "vandalism")).rejects.toThrow();
      await expect(c.call("retract_memory", { memory_id: id })).rejects.toThrow();

      // Each revision names the person whose key wrote it.
      const { rows } = await service.pool.query(
        "SELECT created_by FROM knowledge_revision WHERE knowledge_id = $1 ORDER BY revision",
        [id],
      );
      expect(rows.map((r) => r.created_by)).toEqual([`owner-${round}`, `member-${round}`]);

      await expect(
        owner.workspace.removeMember({ workspaceId: team.id, userId: `owner-${round}` }),
      ).rejects.toMatchObject({ code: "BAD_REQUEST" });
      await owner.workspace.removeMember({ workspaceId: team.id, userId: `member-${round}` });
      await b.revise(id, "written after removal").catch(() => {});
      await expect(memberPc.sync()).rejects.toThrow();
      expect((await a.get(id)).item.currentRevision).toBe(2);
    });

    test("an invitation works once, even when two people race for it", async () => {
      const owner = await service.person(`owner-${round}`);
      const team = await owner.workspace.create({ name: "Acme" });
      const { code } = await owner.workspace.invite({ workspaceId: team.id });
      const people = await Promise.all(
        ["p", "q", "r"].map((name) => service.person(`${name}-${round}`)),
      );
      const joined = await Promise.allSettled(people.map((p) => p.workspace.join({ code })));
      expect(joined.filter((r) => r.status === "fulfilled")).toHaveLength(1);
      expect(await owner.workspace.members({ workspaceId: team.id })).toHaveLength(2);
    });
  });

  /**
   * Random work by three agents on two machines with bad networks, then
   * everyone syncs. Each edit adds a word to the text its agent last saw, so a
   * silent overwrite loses a word. Whatever happened, all machines agree with
   * the server, retracted notes stay retracted, and every word an agent was
   * told was saved is in the current text of a note (or its conflict copy).
   */
  test.each(seeds)("random concurrent work converges (seed %i)", async (seed) => {
    let state = seed * 7919;
    const random = (n: number) => {
      state = (state * 1103515245 + 12345) % 2147483648;
      return Math.floor((state / 2147483648) * n);
    };
    const machines = [laptop, desktop];
    const agents = await Promise.all(
      [laptop, laptop, desktop].map(async (machine) => ({
        machine,
        seen: new Map<string, string>(),
        ...(await machine.agent()),
      })),
    );
    const ids: string[] = [];
    for (const name of ["one", "two", "three"]) ids.push((await agents[0]!.remember(name)).id);
    await desktop.sync();
    const saved: Array<{ id: string; word: string }> = [];
    const retracted = new Set<string>();
    for (let step = 0; step < 40; step++) {
      const agent = agents[random(agents.length)]!;
      const id = ids[random(ids.length)]!;
      const dice = random(20);
      const read = async () => agent.seen.set(id, String((await agent.get(id)).content));
      if (dice < 3) agent.machine.offline();
      else if (dice < 7) agent.machine.online();
      else if (dice < 8) agent.machine.loseReplyTo("knowledge.revise");
      else if (dice < 9) await agent.machine.sync().catch(() => {});
      else if (dice < 12) await read();
      else if (dice === 12 && step > 25)
        await agent.call("retract_memory", { memory_id: id }).then(
          () => retracted.add(id),
          () => {},
        );
      else {
        if (!agent.seen.has(id)) await read();
        const word = `w${step}.`;
        const edit = `${agent.seen.get(id)} ${word}`;
        await agent.revise(id, edit).then(
          () => {
            agent.seen.set(id, edit);
            saved.push({ id, word });
          },
          // Refused: read again before the next try, like an agent would.
          (error) => {
            expect(String(error)).toMatch(/changed since you read it|was retracted/);
            agent.seen.delete(id);
          },
        );
      }
    }
    for (const machine of machines) machine.online();
    const notes = await converged(...machines);
    for (const id of retracted) expect(notes.find((n) => n.id === id)?.status).toBe("retracted");
    const words = new Set(notes.flatMap((note) => note.content.split(/[" ]+/)));
    const lost = saved.filter(({ id, word }) => !retracted.has(id) && !words.has(word));
    expect(lost).toEqual([]);
    expect(saved.length).toBeGreaterThan(5);
  });
});
