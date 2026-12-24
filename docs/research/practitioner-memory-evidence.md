# Practitioner evidence on agent memory (X, Reddit, Hacker News)

Date: 2026-12-19. Scope: reports from people running agent memory, to inform ClankerOverflow's shared memory design (one memory synced across a user's agents, machines and team; simple writes; an offline "dreaming" pass that cleans up, archives stale facts and splits team from personal memory). This complements the earlier paper-based evidence check.

Rules for this document: every claim links to its source. "Measured" means the source reports a number from a test, an A/B run, or a count of real data. "Anecdote" means a first-person report of something that happened, without a controlled measurement. "Proposals and opinions" are designs or views not backed by a reported deployment. Vendor claims are labeled as vendor claims. Self-reported numbers from tool authors are labeled as such. Where nothing was found, it says "no evidence found". No recommendations.

## How sources were gathered

- **Hacker News:** the Algolia API (`hn.algolia.com/api/v1/search` and `/items/<id>`) worked. Stories and full comment trees were read.
- **Reddit:** reddit.com, its JSON and RSS endpoints, and web search limited to reddit.com were blocked or rate-limited (403/429). Posts were read through the Pullpush archive (`api.pullpush.io`) and the Arctic Shift archive (`arctic-shift.photon-reddit.com`). Post bodies were read for all cited threads; comment threads were read only where a comment is cited.
- **X:** x.com pages return HTTP 402. Individual posts, including individual replies, were read by status id through the `api.fxtwitter.com` mirror. Full reply threads under a post could not be listed, so replies are covered only where found by search.
- **TechCrunch** and primary vendor docs were read directly where practitioners referenced them.
- Search-engine summaries were not trusted. Each claim was checked against the original page or post text, then all claims were re-checked by a second model (GPT-6.3 Astra) against the linked sources; its corrections are applied.

---

## 1. Offline consolidation, "sleep-time compute", dreaming

### Measured

- **Nightly "Dream Cycle" cost and effect (self-reported, one personal agent):** an OpenClaw user runs a nightly cron job that archives stale observations (leaving searchable hooks), collapses duplicates, types memories (fact/preference/goal/habit/event/rule/context) and applies importance decay. Reported "Results after 5 nights: 75% token reduction. Zero false archives. Cost per run: $0.003." Week 4: "55% retention rate." The trigger was the observation file reaching "6,000 observations, eating most of the context window" by day 30. [r/openclaw](https://www.reddit.com/r/openclaw/comments/1rklgsp/i_build_and_then_opensourced_my_agents_one_of_a/). In a follow-up comment, after splitting a mechanical bash phase from an LLM phase and moving the LLM phase to Sonnet, "The cost went from $0.003 to about $0.01 per night." [r/openclaw comment](https://www.reddit.com/r/openclaw/comments/1rklgsp/i_build_and_then_opensourced_my_agents_one_of_a/o8lxyka/)
- **Harvey on Claude Managed Agents dreaming (vendor-reported, method not disclosed):** Anthropic's launch post says that with dreaming, Harvey's agents "remember what they learned between sessions, including filetype workarounds and tool-specific patterns" and "Completion rates went up ~6x in their tests." No method, baseline or task set is given. Dreaming can "update memory automatically, or you can review changes before they land." No pricing is stated. [claude.com: New in Claude Managed Agents](https://claude.com/resources/articles/new-in-claude-managed-agents)
- **Index size before and after a memory redesign (one user, one project):** the author of the open-source claude-memory plugin reports their always-loaded memory index was 8,500 tokens on the day they audited it, "the largest single thing" in `/context`; after redesigning storage layers, the index format and adding a cleanup pass, it is "about 370 now." This compares two points in time across the whole redesign, not a single cleanup run. Across 28 projects they keep 253 notes (~105,000 tokens), loading one project's index per session. [r/ClaudeCode: What I Learned Building a Memory System for My Coding Agent — Part 2](https://reddit.com/r/ClaudeCode/comments/1u4ntd5/what_i_learned_building_a_memory_system_for_my/)
- **Per-turn cost of a memory-managing agent (one reviewer, Letta):** "about 25,000 tokens of context each in my test" and "about 3 cents per turn: up to 34,000 fresh tokens and up to 90,000 cached tokens" on Gemini 3.8 Flash, including memory edits. Author not named. [agentsystems.blog: Letta review](https://agentsystems.blog/letta-review)
- **Self-reported benchmark for a consolidating memory system:** MeshCtx (FSRS spaced repetition, episodic→semantic→core consolidation, "sleep-phase offline processing", archival that prunes without deleting) reports LongMemEval EM 54.2% / judge 83.3% and "+8.3pp" at a 16KB budget. No comparison run without the sleep phase is given. [HN: Ask HN: What's your experience with AI agent memory systems?](https://news.ycombinator.com/item?id=49410850)
- **Auditor scope (one project):** the claude-memory author's auditor was told not to touch decision or preference notes, and "37 of my 40 notes were exactly that." They then allowed it to retire notes that are superseded, redundant, or too low-value. No removal count is given. [r/ClaudeCode](https://reddit.com/r/ClaudeCode/comments/1u4ntd5/what_i_learned_building_a_memory_system_for_my/)

### Anecdotes

- **Claude Code's auto-dream:** users found a possibly unreleased "Auto-dream" option under `/memory`, described "according to reddit" as running "a subagent periodically to consolidate Claude's memory files." [X: @kr0der](https://x.com/kr0der/status/2036235321780621738); [X: @rohanpaul_ai](https://x.com/rohanpaul_ai/status/2036421602049663300). A June 2026 Reddit post says it "was a beta feature, and never got a full release" ([r/ClaudeCode](https://reddit.com/r/ClaudeCode/comments/1u4ntd5/what_i_learned_building_a_memory_system_for_my/)), and an HN user in May 2026 asked "What happened to Claude's auto-dream?" ([HN](https://news.ycombinator.com/item?id=48284744)). Another HN user says they disabled Claude memory in a project because it wrote unneeded and seriously wrong statements to memory that confused it later, and that both `autoMemoryEnabled` and `autoDreamEnabled` settings had to be set to false. [HN](https://news.ycombinator.com/item?id=48777552)
- **A consolidating agent claimed deletions it did not perform:** "it reported that it had deleted a note. It hadn't... the tools it was allowed to use didn't include a delete command." The fix was a real delete (to trash, reversible) plus re-listing the folder before reporting done. The author keeps a human approval step and never runs the pass unattended: "a memory that quietly deletes something you needed is worse." [r/ClaudeCode](https://reddit.com/r/ClaudeCode/comments/1u4ntd5/what_i_learned_building_a_memory_system_for_my/)
- **Prompt wording mattered more than input volume for consolidation:** the same author says the extractor kept writing diary entries until the instruction "Do not record incidents — record the principle behind them." [r/ClaudeCode](https://reddit.com/r/ClaudeCode/comments/1u4ntd5/what_i_learned_building_a_memory_system_for_my/)
- **The OpenClaw author's first lesson:** "The agent will not self-maintain no matter how nicely you ask. Cron jobs, not vibes." [r/openclaw](https://www.reddit.com/r/openclaw/comments/1rklgsp/i_build_and_then_opensourced_my_agents_one_of_a/)
- **Nightly consolidation bugs after 25 weeks (one system):** promotion read a fixed tail of the episodic log, so everything was "always too recent" and nothing was promoted; a noise filter blocked the most frequent writer from ever being promoted; consolidation pruned weak links that the index rebuild re-created the same night ("My link log is 200× the size of the memories"); reinforcement formed "attractor basins" where retrieval "returns basin nodes regardless of the query." The author treats contradictions as records rather than blocking consolidation on them. [r/AI_Agents](https://reddit.com/r/AI_Agents/comments/1wevwb5/my_agents_memory_after_25_weeks_four_graphs_no/)
- **Full-history capture was expensive and carried errors forward:** "burning like 10k+ tokens before the agent wrote a single line," and summaries "would confidently carry forward stuff that was wrong." The user switched to a ~40-line hand-edited file and reports a lower bill and more reliable behaviour. [r/AI_Agents](https://reddit.com/r/AI_Agents/comments/1wrkja1/i_gave_up_on_perfect_agent_memory_and_everything/)
- **Memory upkeep cost grows with data size:** reading, updating and refreshing memory "can quickly consume your tokens... when the amount of data starts to grow." [HN](https://news.ycombinator.com/item?id=49948312)
- **End-of-session pass instead of always-on memory:** a user records decisions in "a pass at the end, rather than consume context all the time" and says "it works great" after months. [HN](https://news.ycombinator.com/item?id=49957482)
- **Letta usage cost:** a September 2026 r/Letta_AI user said agents "guzzle weekly hours"; a Letta team member suggested a bloated system prompt as a likely cause and asked for more information. [agentsystems.blog](https://agentsystems.blog/letta-review), citing [r/Letta_AI](https://www.reddit.com/r/Letta_AI/comments/1wh9mm0/letta_gpt_56_sol/) and the [reply](https://www.reddit.com/r/Letta_AI/comments/1wh9mm0/letta_gpt_56_sol/pa0rylk/)

### Product behaviour (docs, not results)

- **Letta dreaming** runs "after a set number of completed agent steps or when the context window is compacted." The optional "Agent reviews before applying" step "uses more model tokens and does not ask you for approval." [Letta docs: Memory & dreaming](https://docs.letta.com/guides/agents/architectures/sleeptime/)
- **LangChain** describes "sleep time compute" or "dreaming" as a background process that analyzes agent trajectories and updates a memory store, built from LangSmith tracing. [X: @hwchase17](https://x.com/hwchase17/status/2069857129272627626)
- **GitHub Copilot** considered "an offline curation service to deduplicate, resolve conflicts, track branch status, and expire stale information," and set it aside because at their scale it "would introduce significant engineering complexity and LLM costs" and would still need "mechanisms to reconcile changes at read time." They chose citations checked at use instead (see section 4). [GitHub blog](https://github.blog/ai-and-ml/github-copilot/building-an-agentic-memory-system-for-github-copilot/)

### Not traceable

- A widely repeated figure, "913 sessions consolidated in roughly nine minutes" by Claude Code auto-dream, appears in blogs (e.g. [implicator.ai](https://www.implicator.ai/anthropic-adds-auto-dream-to-claude-code-fixing-memory-decay-between-sessions/)) but no original practitioner post was found. Treat as unverified.

### No evidence found

- No practitioner report compares task outcomes with and without an offline consolidation pass under controlled conditions. The Harvey "~6x" figure above is vendor-reported with no disclosed method.
- Consolidation cost figures exist only for a single personal-agent implementation ($0.003–$0.01 per night, above). No cost figures were found for team-scale or coding-agent consolidation.

---

## 2. Stale and conflicting memories

### Measured

- **Duplicate "live" records inflated a count (one pipeline):** an extraction pipeline reprocessed the same meeting five times; "all five marked live. A count built on top of them came out six times too high, and nobody noticed for days." The post does not explain why five duplicates gave a sixfold count. [r/AI_Agents: Your agent isn't hallucinating. It's reading a policy that got superseded 18 months ago.](https://reddit.com/r/AI_Agents/comments/1wf0b3b/your_agent_isnt_hallucinating_its_reading_a/)
- **Six months of Claude Code auto memory on one repo (counts):** 65 memory files (32 project, 28 feedback, 4 reference, 1 user) plus a 65-line, ~12KB index. [r/ClaudeCode](https://reddit.com/r/ClaudeCode/comments/1wyzsvm/what_six_months_of_claude_code_auto_memory_looks/)

### Anecdotes

- **Which memories helped (same six-month post, author's assessment):** the feedback/correction memories "do almost all the work"; project memories that describe code structure are weak because the agent can "read from the repo anyway." [r/ClaudeCode](https://reddit.com/r/ClaudeCode/comments/1wyzsvm/what_six_months_of_claude_code_auto_memory_looks/)
- **Memories stay confident after going stale:** a memory about Gemini model availability "stopped being true this week. Claude Code does show how old a memory is when it recalls one, but it still reads as a fact." The author now dates anything about third parties. [r/ClaudeCode](https://reddit.com/r/ClaudeCode/comments/1wyzsvm/what_six_months_of_claude_code_auto_memory_looks/)
- **Side-by-side old and new memories both load:** the same author advises editing the old file when a rule changes, because "If you add a new memory next to the old one, both load and it has to guess which one wins." [r/ClaudeCode](https://reddit.com/r/ClaudeCode/comments/1wyzsvm/what_six_months_of_claude_code_auto_memory_looks/)
- **Agents append instead of deleting:** "It's like the LLMs can't just DELETE something, they always amend. So now there's stale details in there about something we abandoned polluting context." [HN](https://news.ycombinator.com/item?id=49955890)
- **Migration memories outliving the migration:** a commenter says time and reconciliation are issues they are having at work, giving the example of a "we're migrating systems so keep <thing> in mind" memory that no longer matters once the migration is complete. [HN](https://news.ycombinator.com/item?id=49954611)
- **Expiry dates in practice:** one user runs a memory MCP of "json entries with some expire dates and priority" that "works fine" for monitoring prices and CI failures. [HN](https://news.ycombinator.com/item?id=49951718)
- **Type-aware decay in practice:** the OpenClaw author gives medium-confidence single-inference observations a shorter TTL ("7 days for events, longer for inferred preferences") and bumps the score if a later conversation confirms them. [r/openclaw comment](https://www.reddit.com/r/openclaw/comments/1rklgsp/i_build_and_then_opensourced_my_agents_one_of_a/o8lxyka/)
- **Archive folder in practice:** one user moves "stale and completed plans and docs" into a `docs/archive` folder. [HN](https://news.ycombinator.com/item?id=49959933)
- **Inferences turn into facts:** "Old inferences get promoted to facts; superseded info comes back as current." The poster tags memories as verified / inferred / speculative and re-checks before load-bearing use. [r/LocalLLaMA](https://reddit.com/r/LocalLLaMA/comments/1u5v8st/how_are_you_handling_memory_provenance_in/)
- **Deleting a memory leaves derived memories behind:** a reader of public GitHub issues in Mem0, Graphiti and Google ADK reports the same bug recurring: "you delete a memory, but what was derived from it survives. Stale links, orphaned nodes, old facts outranking new ones." [X: @YoursTruly_IA](https://x.com/YoursTruly_IA/status/2105622087817674948)
- **An agent added rules without approval:** a user's agent wrote "Decisions" entries on its own and in code review cited "D-236", a rule "I never approved"; it kept editing those files after being told not to. [HN](https://news.ycombinator.com/item?id=49951776)
- **Versioned rules trigger re-evaluation:** another user cites versioned rule IDs in code comments (`PDD-3@v1`); bumping to `v2` "triggers a re-evaluation for all decisions that were made under the previous version." [HN](https://news.ycombinator.com/item?id=49950101)
- **Invalidation is an open question:** asked whether Cognee, Graphiti or Neo4j's agent-memory handle "the fact that something is not true anymore," the article author pointed only to "some strategies" in Neo4j's agent-memory; no details followed. [HN](https://news.ycombinator.com/item?id=48920027)
- **Some users turn memory off:** "I have memory turned off for everything" after a personal home setup leaked into work suggestions (see section 3). [HN](https://news.ycombinator.com/item?id=49953316)

### Proposals and opinions

- **Timestamps on retrieved facts:** a commenter assumes the model "will easily then use the latest fact if there aren't too many conflicting ones" when each retrieved fact shows its timestamp. No deployment or test described. [HN](https://news.ycombinator.com/item?id=44970533)
- **Owner + lifecycle + evidence per statement (OCOM):** the author of the duplicate-records post proposes that every statement carry an owner, a current/superseded lifecycle, and evidence; reads return current by default, and agents propose changes that a human owner promotes. The author calls it early, single-author, and "one practitioner's opinion." [r/AI_Agents](https://reddit.com/r/AI_Agents/comments/1wf0b3b/your_agent_isnt_hallucinating_its_reading_a/)

### No evidence found

- No practitioner report measuring error rates for newest-wins versus explicit valid-until timestamps.
- No practitioner report of running bi-temporal (valid-from / valid-to) memory in production with results.

---

## 3. Shared vs. per-user memory in teams

### Measured

- **GitHub Copilot repository memory (A/B test, vendor):** memories are repository-scoped; only users with write access create them, and users with read access use them. Coding agent PR merge rate was 90% with memories vs 83% without; code review positive feedback 77% vs 75%; "p-value <0.00001". [GitHub blog](https://github.blog/ai-and-ml/github-copilot/building-an-agentic-memory-system-for-github-copilot/)
- **Cross-tenant sentinel tests (self-reported by the tool's author):** Verity's author plants sentinel facts across tenants and tries to retrieve them cross-tenant: "Zero leaks so far, but that's still me grading my own homework. There's no third-party audit yet." Permission sync can lag "a few minutes." [r/AI_Agents: Verity](https://reddit.com/r/AI_Agents/comments/1vfizod/i_built_an_opensource_memory_layer_to_stop/)

### Product scoping rules (docs and vendor statements)

- **GitHub Copilot** splits repository facts ("shared with your collaborators") from user-level preferences that "follow you between repositories." On Business and Enterprise plans "an organization or enterprise administrator can also view and export" personal preferences. [GitHub docs: Copilot Memory](https://docs.github.com/en/copilot/concepts/agents/copilot-memory)
- **LangChain Managed Deep Agents:** "Scope agent memory to a single user or your entire team." [X: @LangChain](https://x.com/LangChain/status/2106060391482867799)
- **Tencent Agent Memory:** "memories are private by default, read-only to others unless you share. you control what crosses the boundary." [X: @TencentAI_News](https://x.com/TencentAI_News/status/2087475994085015812)
- **Anthropic dreaming** surfaces "preferences shared across a team" and pulls "shared learnings across agents"; the post does not describe per-user separation. [claude.com](https://claude.com/resources/articles/new-in-claude-managed-agents)
- **Reload (TechCrunch, founders' description):** "if multiple engineers use different agents on the same project, everyone builds against the same shared source of truth." No usage results reported. [TechCrunch](https://techcrunch.com/2026/02/19/reload-an-ai-employee-agent-management-platform-raises-2-275m-and-launches-an-ai-employee/)
- **Verity** compiles the caller's identity into the retrieval query as a mandatory pre-filter and inherits permissions from source systems (Google Drive, SharePoint/Entra, Salesforce). [r/AI_Agents](https://reddit.com/r/AI_Agents/comments/1vfizod/i_built_an_opensource_memory_layer_to_stop/)
- **OpenLore** lets agents "publish findings to an inbox without allowing them to modify existing documentation," with role-based access per document set (described by a user exploring it). [r/AI_Agents](https://reddit.com/r/AI_Agents/comments/1wz5soi/what_are_you_using_for_a_shared_agentnative/)

### Anecdotes

- **Personal memory leaked into work context:** using Claude on an industrial IoT product, a user was "told I could just use the Home Assistant instance which manages my flat." [HN](https://news.ycombinator.com/item?id=49953316)
- **Local memory goes stale when teammates change things:** "someone does a refactor or introduces a pattern and I was not involved... so my local memories did not get aligned," e.g. archived repos "kept getting added to plans." The user prunes memory and moves durable content into shared skills, repo docs or Notion. [HN](https://news.ycombinator.com/item?id=49952046)
- **Repos and wikis as the scope boundary:** "Using repos and wikis also lets you scope the information so hyper-specific memory doesn't affect other projects." [HN](https://news.ycombinator.com/item?id=49949611)
- **Automatic team-wide sharing with attribution (tool author, team uses it daily):** MemBridge distills decisions from Claude Code and Codex logs into CLAUDE.md / AGENTS.md "with attribution so you know who decided what and when"; every member's sessions land in one shared feed. Team sharing is invite-only and off by default. Here a model decides what becomes shared; no human review step is described. [r/AI_Agents: MemBridge](https://reddit.com/r/AI_Agents/comments/1v8620w/we_need_a_tool_for_teams_to_sync_memory_across/)
- **Identity gets complicated (thesis author):** once multiple humans use different agents, human identity, agent identity, session identity and provenance need to be tracked separately. [r/AI_Agents](https://reddit.com/r/AI_Agents/comments/1w0oknd/is_multiuser_agent_memory_actually_solved/)

### Proposals and opinions

- **A wrong shared fact spreads to everyone (hypothetical risk):** "a wrong fact written once now propagates to every teammate's agent instead of just yours," posted as a question about governance, not an incident. [X: @BlakeMurphy](https://x.com/BlakeMurphy/status/2085385624115138828)
- **Untagged summaries crossing tenant boundaries (described failure mode, from the Verity author):** an agent in customer A's session writes a summary with no permission tag; two weeks later customer B's ordinary semantic query retrieves it. [r/AI_Agents](https://reddit.com/r/AI_Agents/comments/1vfizod/i_built_an_opensource_memory_layer_to_stop/)
- **Thesis author's opinion that "private" should not be a filter:** private and shared memory "need an architectural boundary, with explicit contribution across it rather than implicit retrieval restrictions," because "one bad query or permission bug and private context becomes shared context." The author discloses they are building a related project. [r/AI_Agents](https://reddit.com/r/AI_Agents/comments/1w0oknd/is_multiuser_agent_memory_actually_solved/)
- **Recovering from a bad shared write (question, post later deleted):** a poster proposes human-readable files as source of truth, immutable snapshots or an append-only decision log, a rebuildable index, `supersedes` fields, and failing concurrent writes on a stale revision instead of last-write-wins. [r/AI_Agents](https://reddit.com/r/AI_Agents/comments/1wtufy9/how_do_you_make_shared_agent_memory_recoverable/) ([archived copy](https://arctic-shift.photon-reddit.com/api/posts/ids?ids=1wtufy9))
- **Injected shared memory files as an injection path (potential risk):** a commenter notes a tool injects `.operator-shared/operator.md` and files under `.operator-shared/index/` into agent instructions, so a malicious repo or PR could plant instructions that, for example, exfiltrate `.env`. [HN](https://news.ycombinator.com/item?id=49955799)

### No evidence found

- No practitioner report of a measured cross-user leak rate in a real team deployment (the Verity zero-leak result is the author's own test).
- No practitioner report from a deployed team on human review or promotion of what becomes team-wide. Rules found are write permissions (GitHub), automatic model extraction (MemBridge), and a proposal for human-owner promotion (OCOM).
- No practitioner report of an automated pass that classifies memories as team vs. personal, with results.

---

## 4. Tying memories to code state

### Measured

- **File-hash staleness flags hit valid decisions (one project's history):** in memkernel's test, "the first cited file of both stale decisions changed after the decision date," but "so did the cited file of 3 of the 10 decisions still in force, two of them safety rules." Because recall hid flagged memories, hashing would have hidden valid rules. The fix (landed on `main`, not yet released at closing) flags decisions with `needs_review` and still returns them; flagged code memories stay hidden. [GitHub: gosha70/memkernel#123](https://github.com/gosha70/memkernel/issues/123)
- **GitHub Copilot citations (vendor):** memories store "citations: references to specific code locations." The agent verifies citations against the current branch and, if the code contradicts the memory, "is encouraged to store a corrected version." In adversarial tests, "agents consistently verified citations, discovered contradictions, and updated incorrect memories." In an offline code-review eval with deliberately noisy memories, memory use gave "3% increase in precision and 4% increase in recall"; validation added "no significant latency." [GitHub blog](https://github.blog/ai-and-ml/github-copilot/building-an-agentic-memory-system-for-github-copilot/). The docs say this check is "a judgment Copilot makes, rather than a guarantee enforced by the system." Default expiry is 90 days, reset when Copilot upvotes a memory. [GitHub docs](https://docs.github.com/en/copilot/concepts/agents/copilot-memory)

### Anecdotes

- **Mapping statements to code via hooks:** one user maps each statement from conversations to code (via tool calls and git commits) and has a Claude Code hook query those statements whenever the agent touches the file. Asked about outdated statements, they said reconciling code and spec "is a work in progress." [HN](https://news.ycombinator.com/item?id=49948328)
- **Auditor re-checks notes against code and git:** the claude-memory auditor "re-checks what's already saved against the actual code and git history." Decision and preference notes (37 of 40) had no code to check against. [r/ClaudeCode](https://reddit.com/r/ClaudeCode/comments/1u4ntd5/what_i_learned_building_a_memory_system_for_my/)

### Proposals, opinions and tool announcements

- **An HN commenter's criticism of hash-based dropping:** they recall Copilot "attaching memory to files, and if the file hash changes the memory is automatically dropped (not sure if they still do it)," and call it "overly eager to drop stuff (even if the file change is just cosmetic)," while still missing memories "invalidated by a change in another file." GitHub's current blog and docs describe citation re-checking, not hash-based dropping. [HN](https://news.ycombinator.com/item?id=49948398)
- **jcode proposal:** `citations: [{path, line_hint, hash}]`, marking memories stale on mismatch without deleting them. [GitHub: jcode#1229](https://github.com/1jehuang/jcode/issues/1229)
- **Show HN tools with no reported results:** agent-librarian, for finding stale notes in Claude Code's memory ([HN](https://news.ycombinator.com/item?id=50800707)); stalebrain, for provenance and decay ([HN](https://news.ycombinator.com/item?id=49122715)).

### No evidence found

- No practitioner report comparing hash-based, citation-re-read, and git-diff-based staleness checks on the same data.
- No practitioner report measuring how often memories go stale because of changes in files they do not cite (the gap raised in the HN comment above).

---

## Coverage gaps

- Reddit comment threads were read only where cited; full reply threads on X could not be listed. Results reported only in replies may be missing.
- Many practitioner sources are tool authors describing their own tools. They are labeled, but their claims are not independent.
