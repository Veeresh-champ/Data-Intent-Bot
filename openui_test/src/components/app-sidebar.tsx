"use client";

import { useEffect } from "react";
import { AgentInterface, useNav } from "@openuidev/react-ui";
import {
  Bell,
  BookOpen,
  ChevronDown,
  Database,
  Globe2,
  Lightbulb,
  LogOut,
  Moon,
  Network,
  Orbit,
  Plug,
  Search,
  Settings,
  ShieldCheck,
  Sparkles,
  Sun,
  Table2,
  Target,
  Workflow,
} from "lucide-react";

import { logout, type SessionUser } from "@/lib/api";
import { useLocalStorage } from "@/lib/use-browser";

/** Tool pages, each rendered by an <AgentInterface.Route> in cloud-chat.tsx. */
export const TOOL_ROUTES = {
  search: "search",
  explorer: "explorer",
  lab: "lab",
  insights: "insights",
  autoInsights: "auto-insights",
  monitors: "monitors",
  opportunities: "opportunities",
  geo: "geo",
  catalog: "catalog",
  prompts: "prompts",
  settings: "settings",
  admin: "admin",
  agents: "agents",
  integrations: "integrations",
  connections: "connections",
} as const;

const TOOLS = [
  { path: TOOL_ROUTES.explorer, label: "Data explorer", icon: <Table2 size={16} /> },
  { path: TOOL_ROUTES.lab, label: "Analytics lab", icon: <Orbit size={16} /> },
  { path: TOOL_ROUTES.insights, label: "Insights studio", icon: <Lightbulb size={16} /> },
  { path: TOOL_ROUTES.autoInsights, label: "Automated insights", icon: <Sparkles size={16} /> },
  { path: TOOL_ROUTES.monitors, label: "KPI monitors", icon: <Bell size={16} /> },
  { path: TOOL_ROUTES.opportunities, label: "Opportunities", icon: <Target size={16} /> },
  { path: TOOL_ROUTES.geo, label: "Geo explorer", icon: <Globe2 size={16} /> },
];

/** Who may open each page. The backend enforces the same rules (a refused
 * call answers 403); hiding a page here is only a convenience.
 *   admin   - administrators only
 *   manager - administrators, and managers read-only (Admin console) */
export type Access = "admin" | "manager";

export function canSee(access: Access, role: string | undefined) {
  if (access === "manager") return role === "admin" || role === "manager";
  return role === "admin";
}

/** Pages limited to some roles. Every other page is part of the user workspace. */
export const RESTRICTED_ROUTES: Partial<Record<string, Access>> = {
  [TOOL_ROUTES.admin]: "manager",
  [TOOL_ROUTES.connections]: "admin",
  [TOOL_ROUTES.agents]: "admin",
  [TOOL_ROUTES.integrations]: "admin",
};

/** Everyone's own data and starting points; each person sees only their own
 * datasets and those shared with them. Administrators manage projects here. */
const WORKSPACE = [
  { path: TOOL_ROUTES.catalog, label: "My datasets", adminLabel: "Data catalog", icon: <Database size={16} /> },
  { path: TOOL_ROUTES.prompts, label: "Prompt library", adminLabel: "Prompt library", icon: <BookOpen size={16} /> },
];

/** Running the workspace: people, usage, and how the agents are connected. */
const ADMIN_TOOLS: { path: string; label: string; icon: React.ReactNode }[] = [
  { path: TOOL_ROUTES.admin, label: "Admin console", icon: <ShieldCheck size={16} /> },
  { path: TOOL_ROUTES.connections, label: "Agent connections", icon: <Workflow size={16} /> },
  { path: TOOL_ROUTES.agents, label: "Agent map", icon: <Network size={16} /> },
  { path: TOOL_ROUTES.integrations, label: "Integrations", icon: <Plug size={16} /> },
];

/** Gear button that opens Settings (sidebar footer and mobile header). */
export function SettingsButton({ className = "qc-icon-button" }: { className?: string }) {
  const { navigate } = useNav();
  return (
    <button
      type="button"
      className={className}
      onClick={(event) => {
        event.stopPropagation();
        navigate(TOOL_ROUTES.settings);
      }}
      aria-label="Settings"
      title="Settings"
    >
      <Settings size={15} />
    </button>
  );
}

/**
 * A labelled sidebar group whose items can be folded away; the open/closed
 * state is remembered per browser. In the collapsed (icon-only) sidebar the
 * label is hidden and the items always show.
 */
function SideSection({ id, label, children }: { id: string; label: string; children: React.ReactNode }) {
  const [stored, setStored] = useLocalStorage(`queryable-side-${id}`);
  const open = stored !== "closed";
  return (
    <nav className="qc-side-section" aria-label={label} data-open={open}>
      <button
        type="button"
        className="qc-side-label qc-side-label--toggle"
        aria-expanded={open}
        onClick={(event) => {
          event.stopPropagation();
          setStored(open ? "closed" : "open");
        }}
      >
        {label}
        <ChevronDown size={12} aria-hidden="true" />
      </button>
      <div className="qc-side-section__items">{children}</div>
    </nav>
  );
}

function SearchShortcut() {
  const { navigate } = useNav();
  useEffect(() => {
    const onKey = (event: KeyboardEvent) => {
      if ((event.ctrlKey || event.metaKey) && event.key.toLowerCase() === "k") {
        event.preventDefault();
        navigate(TOOL_ROUTES.search);
      }
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [navigate]);
  return null;
}

/**
 * Sidebar: brand header, New chat + Search, Tools, Artifacts, My workspace,
 * the Admin section (administrators; managers see the console only), recent
 * conversations, and the signed-in user at the bottom.
 * Built from OpenUI's own sidebar parts, so collapse, mobile drawer and
 * tooltips keep working. Called as a function (not <AppSidebar/>) because
 * AgentInterface finds its slots by the type of its direct children.
 */
export function renderSidebar({
  user,
  mode,
  onToggleTheme,
}: {
  user: SessionUser | null;
  mode: "light" | "dark";
  onToggleTheme: () => void;
}) {
  return (
    <AgentInterface.Sidebar>
      <SearchShortcut />
      <div className="openui-agent-sidebar-actions">
        <AgentInterface.SidebarHeader />
        <div className="openui-agent-sidebar-primary-actions qc-side-primary">
          <AgentInterface.NewChatButton />
          <AgentInterface.SidebarItem
            icon={<Search size={16} />}
            path={TOOL_ROUTES.search}
            trailing={<kbd className="qc-kbd">Ctrl K</kbd>}
          >
            Search chats
          </AgentInterface.SidebarItem>
        </div>
      </div>

      <SideSection id="tools" label="Tools">
        {TOOLS.map((tool) => (
          <AgentInterface.SidebarItem
            key={tool.path}
            icon={tool.icon}
            path={tool.path}
          >
            {tool.label}
          </AgentInterface.SidebarItem>
        ))}
      </SideSection>

      {/* Saved charts, maps and queries from every answer (lib/artifact-storage.ts). */}
      <SideSection id="artifacts" label="Artifacts">
        <AgentInterface.ArtifactNav className="qc-side-artifacts" />
      </SideSection>

      {user && (
        <SideSection id="workspace" label="My workspace">
          {WORKSPACE.map((page) => (
            <AgentInterface.SidebarItem
              key={page.path}
              icon={page.icon}
              path={page.path}
            >
              {user.role === "admin" ? page.adminLabel : page.label}
            </AgentInterface.SidebarItem>
          ))}
        </SideSection>
      )}

      {/* Standard users never see this section; managers see only the console. */}
      {user && canSee("manager", user.role) && (
        <SideSection id="admin" label="Admin">
          {ADMIN_TOOLS.filter((tool) => canSee(RESTRICTED_ROUTES[tool.path] ?? "admin", user.role)).map((tool) => (
            <AgentInterface.SidebarItem
              key={tool.path}
              icon={tool.icon}
              path={tool.path}
            >
              {tool.label}
            </AgentInterface.SidebarItem>
          ))}
        </SideSection>
      )}

      <AgentInterface.SidebarContent className="qc-side-recents">
        <AgentInterface.ThreadList />
      </AgentInterface.SidebarContent>

      {user && (
        <div className="qc-side-user">
          <span className="qc-side-user__avatar" aria-hidden="true">
            {user.display_name.slice(0, 1).toUpperCase()}
          </span>
          <span className="qc-side-user__text">
            <strong title={user.email ?? user.display_name}>{user.display_name}</strong>
            {/* The role comes from the server (Better Auth); this badge only shows it. */}
            <span
              className={`qc-role-badge qc-role-badge--${user.role === "admin" || user.role === "manager" ? user.role : "user"}`}
              title="Your role is set by an administrator"
            >
              {user.role === "admin" ? "Admin" : user.role === "manager" ? "Manager" : "User"}
            </span>
          </span>
          <SettingsButton className="qc-side-user__action" />
          <button
            type="button"
            className="qc-side-user__action"
            onClick={(event) => {
              event.stopPropagation();
              onToggleTheme();
            }}
            aria-label={`Switch to ${mode === "dark" ? "light" : "dark"} mode`}
            title={`Switch to ${mode === "dark" ? "light" : "dark"} mode`}
          >
            {mode === "dark" ? <Sun size={15} /> : <Moon size={15} />}
          </button>
          <button
            type="button"
            className="qc-side-user__action"
            onClick={(event) => {
              event.stopPropagation();
              void logout();
            }}
            aria-label="Sign out"
            title="Sign out"
          >
            <LogOut size={15} />
          </button>
        </div>
      )}
    </AgentInterface.Sidebar>
  );
}
