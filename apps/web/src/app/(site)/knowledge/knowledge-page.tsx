"use client";

import { useState } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { Search, Trash2, EyeOff } from "lucide-react";

import { Input } from "@/components/ui/input";

import { trpcClient } from "@/utils/trpc";

/**
 * Minimal team-memory management surface (plan §3.13): searchable list with
 * kind filters, a detail view with evidence and history, and retract/delete.
 * Revision diffing is deliberately deferred; the CLI covers it.
 */

type KnowledgeItem = {
  id: string;
  kind: string;
  status: string;
  title: string;
  summary: string | null;
  scope: string;
  repositoryId: string | null;
  currentRevision: number;
  stale: boolean;
  reuseRecommendation: "reuse" | "candidate" | "abstain";
  updatedAt: string;
};

const KIND_FILTERS = ["all", "fix", "fact", "decision", "runbook", "entity"] as const;

function recommendationLabel(item: KnowledgeItem): { text: string; className: string } {
  if (item.reuseRecommendation === "reuse") {
    return { text: "supported", className: "text-green-600" };
  }
  if (item.reuseRecommendation === "candidate") {
    return { text: "candidate", className: "text-amber-600" };
  }
  return { text: "blocked", className: "text-red-600" };
}

export default function KnowledgePage() {
  const queryClient = useQueryClient();
  const [query, setQuery] = useState("");
  const [activeQuery, setActiveQuery] = useState("");
  const [kind, setKind] = useState<(typeof KIND_FILTERS)[number]>("all");
  const [selectedId, setSelectedId] = useState<string | null>(null);

  const search = useQuery({
    queryKey: ["knowledge", "search", activeQuery, kind],
    queryFn: async () => {
      const results = (await trpcClient.knowledge.search.query({
        query: activeQuery,
        limit: 50,
        kind: kind === "all" ? undefined : (kind as "fix" | "fact" | "decision" | "runbook" | "entity"),
      })) as KnowledgeItem[];
      return results;
    },
    enabled: activeQuery.length > 0,
  });

  const detail = useQuery({
    queryKey: ["knowledge", "get", selectedId],
    queryFn: async () =>
      trpcClient.knowledge.get.query({ id: selectedId!, includeHistory: false }),
    enabled: Boolean(selectedId),
  });

  const invalidate = () => {
    void queryClient.invalidateQueries({ queryKey: ["knowledge"] });
  };

  const retractMutation = useMutation({
    mutationFn: async (id: string) =>
      trpcClient.knowledge.retract.mutate({ knowledgeId: id }),
    onSuccess: () => {
      invalidate();
      setSelectedId(null);
    },
  });

  const deleteMutation = useMutation({
    mutationFn: async (id: string) => trpcClient.knowledge.delete.mutate({ knowledgeId: id }),
    onSuccess: () => {
      invalidate();
      setSelectedId(null);
    },
  });

  const detailData = detail.data as
    | { item: KnowledgeItem; revision: { content: unknown }; evidence: unknown[] }
    | undefined;

  return (
    <div className="landing-page">
      <main className="mx-auto w-full max-w-3xl px-4 py-10">
        <h1 className="text-2xl font-semibold">Team knowledge</h1>
        <p className="mt-1 text-sm opacity-70">
          Private workspace memory: fixes, facts, and decisions. Blocked entries are never reused.
        </p>

        <form
          className="mt-6 flex gap-2"
          onSubmit={(event) => {
            event.preventDefault();
            setActiveQuery(query.trim());
          }}
        >
          <Input
            className="input-landing"
            placeholder="Search knowledge…"
            value={query}
            onChange={(event) => setQuery(event.target.value)}
            aria-label="Search knowledge"
          />
          <button type="submit" className="btn-primary text-sm">
            <Search className="h-4 w-4" /> Search
          </button>
        </form>

        <div className="mt-3 flex flex-wrap gap-2">
          {KIND_FILTERS.map((option) => (
            <button
              key={option}
              type="button"
              onClick={() => {
                setKind(option);
                setActiveQuery((current) => current || " ");
              }}
              className={`rounded-full border px-3 py-1 text-xs ${
                kind === option ? "btn-primary" : "landing-card"
              }`}
            >
              {option}
            </button>
          ))}
        </div>

        <ul className="mt-6 space-y-2">
          {(search.data ?? []).map((item) => {
            const recommendation = recommendationLabel(item);
            return (
              <li key={item.id} className="landing-card p-4">
                <button
                  type="button"
                  className="w-full text-left"
                  onClick={() => setSelectedId(item.id)}
                >
                  <div className="flex items-center justify-between gap-2">
                    <span className="font-medium">{item.title}</span>
                    <span className={`text-xs font-semibold ${recommendation.className}`}>
                      {recommendation.text}
                    </span>
                  </div>
                  <div className="mt-1 text-xs opacity-60">
                    {item.kind} · {item.status} · rev {item.currentRevision} ·{" "}
                    {item.scope}
                    {item.repositoryId ? ` (${item.repositoryId})` : ""}
                    {item.stale ? " · stale" : ""}
                  </div>
                </button>
              </li>
            );
          })}
          {activeQuery.length > 0 && search.data?.length === 0 && (
            <li className="landing-card p-4 text-sm opacity-70">No knowledge matches.</li>
          )}
        </ul>

        {selectedId && detailData && (
          <div className="landing-card mt-6 p-5">
            <div className="flex items-start justify-between gap-3">
              <div>
                <h2 className="text-lg font-semibold">{detailData.item.title}</h2>
                <p className="mt-1 text-xs opacity-60">
                  {detailData.item.kind} · {detailData.item.status} · revision{" "}
                  {detailData.item.currentRevision}
                </p>
              </div>
              <div className="flex gap-2">
                <button
                  type="button"
                  className="btn-primary text-xs"
                  onClick={() => retractMutation.mutate(detailData.item.id)}
                >
                  <EyeOff className="h-3.5 w-3.5" /> Retract
                </button>
                <button
                  type="button"
                  className="btn-primary text-xs"
                  onClick={() => deleteMutation.mutate(detailData.item.id)}
                >
                  <Trash2 className="h-3.5 w-3.5" /> Delete
                </button>
              </div>
            </div>
            {detailData.item.summary && (
              <p className="mt-3 text-sm">{detailData.item.summary}</p>
            )}
            <pre className="mt-3 max-h-64 overflow-auto rounded-md bg-black/5 p-3 text-xs">
              {JSON.stringify(detailData.revision.content, null, 2)}
            </pre>
            <p className="mt-2 text-xs opacity-60">
              {detailData.evidence.length} evidence record(s) attached to the current revision.
            </p>
          </div>
        )}
      </main>
    </div>
  );
}
