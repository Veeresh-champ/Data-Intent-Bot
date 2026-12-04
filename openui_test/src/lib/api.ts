/**
 * fetch wrapper for calls to the FastAPI backend (via the /api rewrite).
 * A 401 means the session expired or was revoked: go back to the login page.
 */
export const authFetch: typeof fetch = async (input, init) => {
  const response = await fetch(input, { credentials: "same-origin", ...init });
  if (response.status === 401 && typeof window !== "undefined") {
    window.location.assign("/login?expired=1");
  }
  return response;
};

export type SessionUser = {
  /** Stable account key: the email address with Better Auth, the username otherwise. */
  username: string;
  email?: string;
  display_name: string;
  role: string;
  plan?: string;
  session_expires_at?: string;
};

export type AuthProvider = "better_auth" | "local";
export type AuthConfig = { provider: AuthProvider; signup_enabled: boolean };

/** Which sign-in the backend uses. Public; cached for the page's lifetime. */
let authConfigPromise: Promise<AuthConfig> | null = null;
export function fetchAuthConfig(): Promise<AuthConfig> {
  if (!authConfigPromise) {
    authConfigPromise = fetch("/api/session/config", { credentials: "same-origin" })
      .then((response) => (response.ok ? response.json() : Promise.reject(new Error(`HTTP ${response.status}`))))
      .then((config: Partial<AuthConfig>): AuthConfig => ({
        provider: config.provider === "better_auth" ? "better_auth" : "local",
        signup_enabled: Boolean(config.signup_enabled),
      }))
      .catch((error: unknown) => {
        authConfigPromise = null; // retry next time (backend may be waking up)
        throw error;
      });
  }
  return authConfigPromise;
}

export async function fetchCurrentUser(): Promise<SessionUser | null> {
  const response = await fetch("/api/session", { credentials: "same-origin" });
  if (!response.ok) return null;
  const data = (await response.json()) as { user: SessionUser };
  return data.user;
}

/** Browser-side choices (selected dataset, project, model, panels) belong to
 * the person who made them: forget them when that person signs out. */
export function clearLocalPreferences(): void {
  try {
    const keys: string[] = [];
    for (let index = 0; index < window.localStorage.length; index += 1) {
      const key = window.localStorage.key(index);
      if (key && (key.startsWith("qc-") || (key.startsWith("queryable-") && key !== "queryable-chat-theme"))) {
        keys.push(key);
      }
    }
    keys.forEach((key) => window.localStorage.removeItem(key));
  } catch {
    // Storage blocked: nothing to clear.
  }
}

export async function logout(): Promise<void> {
  try {
    const { provider } = await fetchAuthConfig().catch(() => ({ provider: "local" as AuthProvider }));
    await fetch(provider === "better_auth" ? "/api/auth/sign-out" : "/api/auth/logout", {
      method: "POST",
      credentials: "same-origin",
      headers: { "Content-Type": "application/json" },
      body: "{}",
    });
  } finally {
    clearLocalPreferences();
    window.location.assign("/login");
  }
}

/** Error text from a FastAPI error body ({detail: {message}} or {error: {message}}). */
export async function errorMessage(response: Response, fallback: string): Promise<string> {
  try {
    const body = await response.json();
    return body?.detail?.message ?? body?.error?.message ?? body?.message ?? fallback;
  } catch {
    return fallback;
  }
}
