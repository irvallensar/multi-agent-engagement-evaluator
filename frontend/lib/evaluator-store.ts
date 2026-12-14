export type EvaluatorStep = "idle" | "evaluating" | "complete";
export type ThemePreference = "light" | "dark" | "system";

export interface EvaluatorState {
  version: 1;
  hydrated: boolean;
  threadId: string;
  text: string;
  uploadedFileName: string | null;
  step: EvaluatorStep;
  scorecard: string;
  tags: string[];
  evaluationStatus: string;
  interruptedByRefresh: boolean;
  storageWarning: string | null;
  updatedAt: number;
}

const DRAFT_STORAGE_KEY = "mae:evaluator-state:v1";
const THEME_STORAGE_KEY = "mae:theme:v1";
const MAX_PERSISTED_TEXT_CHARS = 500_000;

export function generateSessionId(): string {
  if (typeof crypto !== "undefined" && typeof crypto.randomUUID === "function") {
    return `session-${crypto.randomUUID().slice(0, 8)}`;
  }
  return `session-${Math.random().toString(36).slice(2, 10)}`;
}

const SERVER_STATE: EvaluatorState = {
  version: 1,
  hydrated: false,
  threadId: "",
  text: "",
  uploadedFileName: null,
  step: "idle",
  scorecard: "",
  tags: [],
  evaluationStatus: "",
  interruptedByRefresh: false,
  storageWarning: null,
  updatedAt: 0,
};

let clientState: EvaluatorState | null = null;
const stateListeners = new Set<() => void>();

function emitStateChange() {
  for (const listener of stateListeners) {
    listener();
  }
}

function readStoredState(): EvaluatorState {
  const freshBase: EvaluatorState = {
    version: 1,
    hydrated: true,
    threadId: generateSessionId(),
    text: "",
    uploadedFileName: null,
    step: "idle",
    scorecard: "",
    tags: [],
    evaluationStatus: "",
    interruptedByRefresh: false,
    storageWarning: null,
    updatedAt: Date.now(),
  };

  if (typeof window === "undefined") return SERVER_STATE;

  try {
    const raw = window.localStorage.getItem(DRAFT_STORAGE_KEY);
    if (!raw) {
      persistStateToStorage(freshBase);
      return freshBase;
    }

    const parsed: unknown = JSON.parse(raw);
    if (!parsed || typeof parsed !== "object") {
      return freshBase;
    }

    const data = parsed as Record<string, unknown>;
    if (data.version !== 1) {
      return freshBase;
    }

    const savedStep = data.step;
    const wasEvaluating = savedStep === "evaluating";
    const text = typeof data.text === "string" ? data.text : "";
    const scorecard = typeof data.scorecard === "string" ? data.scorecard : "";
    const tags = Array.isArray(data.tags)
      ? data.tags.filter((item): item is string => typeof item === "string")
      : [];
    const threadId =
      typeof data.threadId === "string" && data.threadId.trim()
        ? data.threadId
        : generateSessionId();
    const uploadedFileName =
      typeof data.uploadedFileName === "string" && data.uploadedFileName.trim()
        ? data.uploadedFileName
        : null;
    const evaluationStatus =
      typeof data.evaluationStatus === "string" ? data.evaluationStatus : "";
    const updatedAt =
      typeof data.updatedAt === "number" && Number.isFinite(data.updatedAt)
        ? data.updatedAt
        : Date.now();

    // If the page refreshed mid-evaluation, the browser aborted the fetch.
    // Recover cleanly to "idle" with all inputs intact instead of trapping on a spinner.
    const recoveredStep: EvaluatorStep =
      savedStep === "complete" && scorecard.trim().length > 0 ? "complete" : "idle";

    const restored: EvaluatorState = {
      version: 1,
      hydrated: true,
      threadId,
      text,
      uploadedFileName,
      step: recoveredStep,
      scorecard: recoveredStep === "complete" ? scorecard : "",
      tags: recoveredStep === "complete" ? tags : [],
      evaluationStatus: recoveredStep === "complete" ? evaluationStatus : "",
      interruptedByRefresh: wasEvaluating && text.trim().length > 0,
      storageWarning: null,
      updatedAt,
    };

    if (wasEvaluating) {
      persistStateToStorage(restored);
    }

    return restored;
  } catch {
    // Corrupted JSON or storage access blocked (e.g., strict private browsing)
    return {
      ...freshBase,
      storageWarning:
        "Local browser storage is unavailable, so drafts cannot be saved across refreshes in this window.",
    };
  }
}

function persistStateToStorage(state: EvaluatorState): string | null {
  if (typeof window === "undefined") return null;

  const textTooLargeForStorage = state.text.length > MAX_PERSISTED_TEXT_CHARS;
  const payload = {
    version: 1 as const,
    threadId: state.threadId,
    text: textTooLargeForStorage
      ? state.text.slice(0, MAX_PERSISTED_TEXT_CHARS)
      : state.text,
    uploadedFileName: state.uploadedFileName,
    step: state.step,
    scorecard: state.scorecard,
    tags: state.tags,
    evaluationStatus: state.evaluationStatus,
    updatedAt: state.updatedAt,
  };

  try {
    window.localStorage.setItem(DRAFT_STORAGE_KEY, JSON.stringify(payload));
    return textTooLargeForStorage
      ? "Draft is very large; only the first 500,000 characters were saved for refresh recovery."
      : null;
  } catch (err) {
    if (err instanceof DOMException && err.name === "QuotaExceededError") {
      return "Browser storage quota is full, so this draft could not be auto-saved for refresh recovery.";
    }
    return "Local browser storage is unavailable, so drafts cannot be saved across refreshes.";
  }
}

export function getServerEvaluatorState(): EvaluatorState {
  return SERVER_STATE;
}

export function getClientEvaluatorState(): EvaluatorState {
  if (typeof window === "undefined") return SERVER_STATE;
  if (!clientState) {
    clientState = readStoredState();
  }
  return clientState;
}

export function subscribeEvaluatorState(listener: () => void): () => void {
  stateListeners.add(listener);

  const handleStorage = (event: StorageEvent) => {
    if (event.key === DRAFT_STORAGE_KEY) {
      clientState = readStoredState();
      emitStateChange();
    }
  };

  if (typeof window !== "undefined") {
    window.addEventListener("storage", handleStorage);
  }

  return () => {
    stateListeners.delete(listener);
    if (typeof window !== "undefined") {
      window.removeEventListener("storage", handleStorage);
    }
  };
}

export function updateEvaluatorState(
  updater: Partial<EvaluatorState> | ((prev: EvaluatorState) => EvaluatorState)
): void {
  const prev = getClientEvaluatorState();
  const nextBase: EvaluatorState =
    typeof updater === "function"
      ? updater(prev)
      : {
          ...prev,
          ...updater,
        };

  const nextWithMeta: EvaluatorState = {
    ...nextBase,
    version: 1,
    hydrated: true,
    updatedAt: Date.now(),
  };

  const warning = persistStateToStorage(nextWithMeta);
  clientState = {
    ...nextWithMeta,
    storageWarning: warning,
  };
  emitStateChange();
}

export function resetEvaluatorSession(): void {
  updateEvaluatorState({
    threadId: generateSessionId(),
    text: "",
    uploadedFileName: null,
    step: "idle",
    scorecard: "",
    tags: [],
    evaluationStatus: "",
    interruptedByRefresh: false,
  });
}

// ==========================================
// Theme store (persisted across refreshes, respects system preference)
// ==========================================
let clientDarkMode: boolean | null = null;
const themeListeners = new Set<() => void>();

function emitThemeChange() {
  for (const listener of themeListeners) {
    listener();
  }
}

function readStoredDarkMode(): boolean {
  if (typeof window === "undefined") return false;
  try {
    const stored = window.localStorage.getItem(THEME_STORAGE_KEY);
    if (stored === "dark") return true;
    if (stored === "light") return false;
  } catch {
    // Ignore storage access failures
  }
  return window.matchMedia("(prefers-color-scheme: dark)").matches;
}

export function getServerDarkMode(): boolean {
  return false;
}

export function getClientDarkMode(): boolean {
  if (typeof window === "undefined") return false;
  if (clientDarkMode === null) {
    clientDarkMode = readStoredDarkMode();
  }
  return clientDarkMode;
}

export function subscribeDarkMode(listener: () => void): () => void {
  themeListeners.add(listener);

  if (typeof window === "undefined") {
    return () => {
      themeListeners.delete(listener);
    };
  }

  const mediaQuery = window.matchMedia("(prefers-color-scheme: dark)");
  const handleMediaChange = (e: MediaQueryListEvent) => {
    try {
      const explicit = window.localStorage.getItem(THEME_STORAGE_KEY);
      if (explicit === "dark" || explicit === "light") return;
    } catch {
      // Fall through to system preference
    }
    clientDarkMode = e.matches;
    emitThemeChange();
  };

  const handleStorage = (event: StorageEvent) => {
    if (event.key === THEME_STORAGE_KEY) {
      clientDarkMode = readStoredDarkMode();
      emitThemeChange();
    }
  };

  mediaQuery.addEventListener("change", handleMediaChange);
  window.addEventListener("storage", handleStorage);

  return () => {
    themeListeners.delete(listener);
    mediaQuery.removeEventListener("change", handleMediaChange);
    window.removeEventListener("storage", handleStorage);
  };
}

export function toggleDarkMode(): void {
  const next = !getClientDarkMode();
  clientDarkMode = next;
  if (typeof window !== "undefined") {
    try {
      window.localStorage.setItem(THEME_STORAGE_KEY, next ? "dark" : "light");
    } catch {
      // Ignore storage write failures
    }
  }
  emitThemeChange();
}
