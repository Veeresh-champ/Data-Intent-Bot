"use client";

import { useCallback, useEffect, useState } from "react";
import { Database } from "lucide-react";

import { useApi } from "@/components/tools/shared";

/**
 * Which of the built-in dashboards the Insights studio and Analytics lab show
 * below their project views (GET /api/datasets). The backend lists a dashboard
 * only when its collection exists and the user may read it, so on a fresh
 * database the list is empty and no classic panel is shown. The choice is
 * remembered per browser and shared by both pages.
 */

export type DatasetId = "span" | "ibm_hr";
type Dataset = { id: DatasetId; label: string; description: string };

const KEY = "qc-dataset";
const EVENT = "qc-dataset-change";

function stored(): string | null {
  try {
    return window.localStorage.getItem(KEY);
  } catch {
    return null;
  }
}

export function useDataset() {
  const { data } = useApi<{ datasets: Dataset[] }>("/api/datasets");
  const [choice, setChoice] = useState<string | null>(null);

  useEffect(() => {
    const sync = () => setChoice(stored());
    sync();
    window.addEventListener(EVENT, sync);
    return () => window.removeEventListener(EVENT, sync);
  }, []);

  const datasets = data?.datasets ?? [];
  // Fall back to the first available dataset when the stored choice is not (or
  // no longer) available; null when there is none (nothing to show).
  const dataset: DatasetId | null = datasets.find((d) => d.id === choice)?.id ?? datasets[0]?.id ?? null;

  const setDataset = useCallback((id: DatasetId) => {
    try {
      window.localStorage.setItem(KEY, id);
    } catch {
      /* storage blocked: the choice still applies to this page */
    }
    setChoice(id);
    window.dispatchEvent(new Event(EVENT));
  }, []);

  return { datasets, dataset, setDataset };
}

export function DatasetSwitch({ datasets, dataset, onChange }: { datasets: Dataset[]; dataset: DatasetId; onChange: (id: DatasetId) => void }) {
  if (datasets.length < 2) return null;
  return (
    <div className="qc-segmented lab-dataset" role="tablist" aria-label="Dataset">
      {datasets.map((d) => (
        <button
          key={d.id}
          type="button"
          role="tab"
          aria-selected={d.id === dataset}
          className={d.id === dataset ? "is-active" : ""}
          title={d.description}
          onClick={() => onChange(d.id)}
        >
          <Database size={12} /> {d.label}
        </button>
      ))}
    </div>
  );
}
