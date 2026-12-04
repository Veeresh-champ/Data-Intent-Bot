import { PromptTemplate } from "@openuidev/react-ui";
import { FileSpreadsheet, HelpCircle, Sparkles, Upload } from "lucide-react";

export const BRAND_LOGOS = {
  LIGHT: "/queryable-logo-light.svg",
  DARK: "/queryable-logo-dark.svg",
};

/*
 * Dataset-agnostic welcome prompts, shown until (or unless) the backend
 * returns suggestions built from the columns of the user's own datasets
 * (GET /api/saved-questions/suggestions). A fresh deployment has no data, so
 * nothing here may refer to any particular dataset.
 */

export const PROMPT_TEMPLATES: PromptTemplate[] = [
  {
    displayText: "Get started",
    prompt: "",
    icon: <Sparkles size={16} />,
    completions: [
      {
        displayText: "Upload a dataset to get started",
        prompt: "How do I upload a dataset to get started?",
        icon: <></>,
      },
      {
        displayText: "What can you do?",
        prompt: "What can you do?",
        icon: <></>,
      },
      {
        displayText: "How do I upload a CSV or Excel file?",
        prompt: "How do I upload a CSV or Excel file?",
        icon: <></>,
      },
      {
        displayText: "Which datasets can I ask about?",
        prompt: "Which datasets are available to me?",
        icon: <></>,
      },
    ],
  },
];

export const STARTERS = [
  {
    displayText: "Upload a dataset to get started",
    prompt: "How do I upload a dataset to get started?",
    icon: <Upload size={14} />,
  },
  {
    displayText: "What can you do?",
    prompt: "What can you do?",
    icon: <HelpCircle size={14} />,
  },
  {
    displayText: "How do I upload a CSV or Excel file?",
    prompt: "How do I upload a CSV or Excel file?",
    icon: <FileSpreadsheet size={14} />,
  },
];
