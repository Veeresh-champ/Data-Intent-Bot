"use client";

import { useState } from "react";
import { ArrowUpRight, BookOpen, Bookmark, Building2, Database, Globe2, Plus, Search, ShoppingCart, Trash2, TrendingUp } from "lucide-react";

import { ToolPage, useApi, useAsk } from "@/components/tools/shared";
import { authFetch, errorMessage } from "@/lib/api";

type Suggestions = { groups: { dataset: string; label: string; questions: string[] }[] };
type Saved = { questions: { id: string; question: string; title: string; mine: boolean; shared: boolean }[] };

// Curated examples for the optional sample datasets; each group is shown only
// when every dataset it is about is available to the user (`needs`), so a
// fresh database shows none of them.
const LIBRARY: { group: string; icon: React.ReactNode; needs: string[]; prompts: string[] }[] = [
  {
    group: "Geography",
    needs: ["span_companies"],
    icon: <Globe2 size={15} />,
    prompts: [
      "Show the number of companies per country",
      "Which country has the highest total HR tech spend?",
      "Show the number of customers per country",
      "Which country does Professional Services Company 001 belong to?",
      "Compare average HR tech spend in India, Germany and Canada",
    ],
  },
  {
    group: "Companies & HR tech",
    needs: ["span_companies"],
    icon: <Building2 size={15} />,
    prompts: [
      "Compare the average annual HR technology spend by deployment type",
      "Which HR technologies are used by the most companies? Show the top 8",
      "Total HR tech spend by industry",
      "Which industries have the largest average employee count?",
    ],
  },
  {
    group: "Sales & orders",
    needs: ["orders", "products"],
    icon: <ShoppingCart size={15} />,
    prompts: [
      "How many orders are there in each order status?",
      "Show the number of products per category",
      "What is the average order quantity per product?",
    ],
  },
  {
    group: "Trends",
    needs: ["sales_cleaned", "customers"],
    icon: <TrendingUp size={15} />,
    prompts: [
      "Show total revenue per month in 2024 from sales",
      "Which month had the highest revenue?",
      "How many customers signed up per month?",
    ],
  },
];

function PromptCard({ prompt, onAsk, onRemove }: { prompt: string; onAsk: (p: string) => void; onRemove?: () => void }) {
  return (
    <div className="qc-prompt-card-wrap">
      <button type="button" className="qc-prompt-card" onClick={() => onAsk(prompt)}>
        <span>{prompt}</span>
        <ArrowUpRight size={15} />
      </button>
      {onRemove && (
        <button type="button" className="qc-icon-button qc-prompt-remove" onClick={onRemove} aria-label={`Remove saved question: ${prompt}`}>
          <Trash2 size={13} />
        </button>
      )}
    </div>
  );
}

function SavedQuestions({ needle, onAsk }: { needle: string; onAsk: (p: string) => void }) {
  const saved = useApi<Saved>("/api/saved-questions");
  const [draft, setDraft] = useState("");
  const [error, setError] = useState<string | null>(null);
  const call = async (url: string, init: RequestInit) => {
    setError(null);
    const response = await authFetch(url, init);
    if (!response.ok) setError(await errorMessage(response, "The request failed."));
    saved.reload();
  };
  const items = (saved.data?.questions ?? []).filter((q) => !needle || q.question.toLowerCase().includes(needle));
  return (
    <section className="qc-prompt-group">
      <h2 className="qc-section-title"><Bookmark size={15} /> My saved questions</h2>
      <form
        className="qc-saved-form"
        onSubmit={(e) => {
          e.preventDefault();
          if (!draft.trim()) return;
          void call("/api/saved-questions", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ question: draft.trim() }) });
          setDraft("");
        }}
      >
        <input className="qc-input" value={draft} maxLength={2000} onChange={(e) => setDraft(e.target.value)} placeholder="Save a question to reuse it…" aria-label="Question to save" />
        <button type="submit" className="qc-ghost-button" disabled={!draft.trim()}><Plus size={13} /> Save</button>
      </form>
      {error && <p className="qr-error" role="alert">{error}</p>}
      {items.length > 0 && (
        <div className="qc-prompt-grid">
          {items.map((q) => (
            <PromptCard key={q.id} prompt={q.question} onAsk={onAsk}
                        onRemove={q.mine ? () => void call(`/api/saved-questions/${q.id}`, { method: "DELETE" }) : undefined} />
          ))}
        </div>
      )}
    </section>
  );
}

export function PromptsPage() {
  const ask = useAsk();
  const [filter, setFilter] = useState("");
  const needle = filter.trim().toLowerCase();
  const suggestions = useApi<Suggestions>("/api/saved-questions/suggestions");
  const available = new Set((suggestions.data?.groups ?? []).map((g) => g.dataset));

  return (
    <ToolPage
      icon={<BookOpen size={13} />}
      eyebrow="Prompt library"
      title="Start from a proven question"
      description="Questions built from the columns of the datasets you can use, your saved questions, and curated examples. Click one to open it in a new chat."
    >
      <label className="qc-search">
        <Search size={15} />
        <input value={filter} onChange={(e) => setFilter(e.target.value)} placeholder="Search prompts…" />
      </label>
      <div className="qc-prompt-groups">
        <SavedQuestions needle={needle} onAsk={ask} />
        {suggestions.loading && <p className="qc-muted">Reading your datasets…</p>}
        {suggestions.data && suggestions.data.groups.length === 0 && (
          <section className="qc-prompt-group" aria-label="No datasets yet">
            <h2 className="qc-section-title"><Database size={15} /> No datasets yet</h2>
            <p className="qc-muted">
              Upload a CSV or Excel file and questions built from its columns will appear here. Until then, you can save your own questions above.
            </p>
          </section>
        )}
        {(suggestions.data?.groups ?? []).map((group) => {
          const prompts = group.questions.filter((p) => !needle || p.toLowerCase().includes(needle));
          if (!prompts.length) return null;
          return (
            <section key={group.dataset} className="qc-prompt-group">
              <h2 className="qc-section-title"><Database size={15} /> {group.label}</h2>
              <div className="qc-prompt-grid">
                {prompts.map((prompt) => <PromptCard key={prompt} prompt={prompt} onAsk={ask} />)}
              </div>
            </section>
          );
        })}
        {LIBRARY.filter((group) => group.needs.every((name) => available.has(name))).map((group) => {
          const prompts = group.prompts.filter((p) => !needle || p.toLowerCase().includes(needle));
          if (!prompts.length) return null;
          return (
            <section key={group.group} className="qc-prompt-group">
              <h2 className="qc-section-title">
                {group.icon} {group.group}
              </h2>
              <div className="qc-prompt-grid">
                {prompts.map((prompt) => (
                  <button key={prompt} type="button" className="qc-prompt-card" onClick={() => ask(prompt)}>
                    <span>{prompt}</span>
                    <ArrowUpRight size={15} />
                  </button>
                ))}
              </div>
            </section>
          );
        })}
      </div>
    </ToolPage>
  );
}
