"use client";

import { useState, useEffect, useRef, useSyncExternalStore } from "react";
import {
  Play,
  CheckCircle,
  Loader2,
  Upload,
  Target,
  Download,
  Sun,
  Moon,
  AlertCircle,
  RefreshCw,
  X,
  FileText,
  Trash2,
  Info,
  Pencil,
  ShieldAlert,
} from "lucide-react";
import ReactMarkdown from "react-markdown";
import {
  type AppError,
  EVAL_TIMEOUT_MS,
  MAX_FILE_SIZE_BYTES,
  MAX_TEXT_CHARS,
  MIN_TEXT_CHARS,
  classifyFetchError,
  classifyFileUploadError,
  parseHttpError,
  validateSubmissionText,
} from "../lib/errors";
import {
  getClientDarkMode,
  getClientEvaluatorState,
  getServerDarkMode,
  getServerEvaluatorState,
  resetEvaluatorSession,
  subscribeDarkMode,
  subscribeEvaluatorState,
  toggleDarkMode,
  updateEvaluatorState,
} from "../lib/evaluator-store";

const LOADING_STEPS = [
  "Initializing multi-agent pipeline...",
  "Connecting to evaluation backend...",
  "Running academic guardrail check...",
  "Reviewer Agents are analyzing rhetorical structure...",
  "Extracting Appraisal Framework discourse spans...",
  "Aggregator Agent synthesizing scorecard...",
  "Finalizing evaluation payload...",
] as const;

interface PdfTextItem {
  str?: string;
}

interface EvaluationApiResponse {
  scorecard?: unknown;
  tags?: unknown;
  status?: unknown;
}

export default function Home() {
  const state = useSyncExternalStore(
    subscribeEvaluatorState,
    getClientEvaluatorState,
    getServerEvaluatorState
  );
  const isDarkMode = useSyncExternalStore(
    subscribeDarkMode,
    getClientDarkMode,
    getServerDarkMode
  );

  const [error, setError] = useState<AppError | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [isParsingFile, setIsParsingFile] = useState(false);
  const [loadingStepIndex, setLoadingStepIndex] = useState(0);

  const fileInputRef = useRef<HTMLInputElement>(null);
  const abortControllerRef = useRef<AbortController | null>(null);
  const userCancelledRef = useRef(false);
  const timedOutRef = useRef(false);

  const {
    hydrated,
    step,
    threadId,
    text,
    uploadedFileName,
    scorecard,
    tags,
    evaluationStatus,
    interruptedByRefresh,
    storageWarning,
  } = state;

  const loadingMessage =
    step === "evaluating"
      ? LOADING_STEPS[loadingStepIndex % LOADING_STEPS.length]
      : LOADING_STEPS[0];

  // Cycle loading status messages only while evaluating
  useEffect(() => {
    if (step !== "evaluating") return;
    const interval = setInterval(() => {
      setLoadingStepIndex((prev) => (prev + 1) % LOADING_STEPS.length);
    }, 15_000);
    return () => clearInterval(interval);
  }, [step]);

  // Warn before unloading ONLY while an evaluation request is actively in-flight
  useEffect(() => {
    if (step !== "evaluating") return;
    const handleBeforeUnload = (event: BeforeUnloadEvent) => {
      event.preventDefault();
    };
    window.addEventListener("beforeunload", handleBeforeUnload);
    return () => window.removeEventListener("beforeunload", handleBeforeUnload);
  }, [step]);

  // Clean up any active request on unmount
  useEffect(() => {
    return () => {
      abortControllerRef.current?.abort();
    };
  }, []);

  const charCount = text.length;
  const wordCount = text.trim() ? text.trim().split(/\s+/).length : 0;
  const isOverCharLimit = charCount > MAX_TEXT_CHARS;
  const isRejectedResult = evaluationStatus === "rejected";

  const handleTextChange = (nextText: string) => {
    if (error && (error.code === "EMPTY_TEXT" || error.code === "TEXT_TOO_SHORT" || error.code === "TEXT_TOO_LONG")) {
      setError(null);
    }
    updateEvaluatorState({
      text: nextText,
      uploadedFileName: nextText.trim() ? uploadedFileName : null,
      interruptedByRefresh: false,
    });
  };

  const handleClearDraft = () => {
    setError(null);
    setNotice(null);
    updateEvaluatorState({
      text: "",
      uploadedFileName: null,
      interruptedByRefresh: false,
    });
    if (fileInputRef.current) fileInputRef.current.value = "";
  };

  const handleFileUpload = async (e: React.ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0];
    if (!file) return;

    setError(null);
    setNotice(null);

    if (file.size > MAX_FILE_SIZE_BYTES) {
      const sizeMb = (file.size / (1024 * 1024)).toFixed(2);
      setError({
        title: "File Exceeds 2 MB Limit",
        message: `"${file.name}" is ${sizeMb} MB, which exceeds the 2 MB upload limit.`,
        action: "Upload a smaller .txt, .md, .docx, or .pdf file, or paste the relevant section directly.",
        code: "FILE_TOO_LARGE",
        retryable: false,
      });
      if (fileInputRef.current) fileInputRef.current.value = "";
      return;
    }

    const fileExt = file.name.includes(".")
      ? file.name.split(".").pop()?.toLowerCase()
      : undefined;

    if (fileExt === "doc") {
      setError({
        title: "Legacy .doc Format Not Supported",
        message: `"${file.name}" uses the legacy binary Word (.doc) format, which cannot be parsed in the browser.`,
        action: "Re-save the document as .docx or .pdf and upload again.",
        code: "UNSUPPORTED_LEGACY_DOC",
        retryable: false,
      });
      if (fileInputRef.current) fileInputRef.current.value = "";
      return;
    }

    if (fileExt !== "txt" && fileExt !== "md" && fileExt !== "docx" && fileExt !== "pdf") {
      setError({
        title: `Unsupported File Type${fileExt ? ` (.${fileExt})` : ""}`,
        message: `"${file.name}" cannot be imported directly.`,
        action: "Please upload a .txt, .md, .docx, or .pdf document.",
        code: "UNSUPPORTED_FILE_TYPE",
        retryable: false,
      });
      if (fileInputRef.current) fileInputRef.current.value = "";
      return;
    }

    setIsParsingFile(true);
    try {
      let extractedText = "";

      if (fileExt === "txt" || fileExt === "md") {
        extractedText = await file.text();
      } else if (fileExt === "docx") {
        const mammoth = await import("mammoth");
        const arrayBuffer = await file.arrayBuffer();
        const result = await mammoth.extractRawText({ arrayBuffer });
        extractedText = result.value;
      } else if (fileExt === "pdf") {
        const pdfjsLib = await import("pdfjs-dist");
        pdfjsLib.GlobalWorkerOptions.workerSrc = `https://unpkg.com/pdfjs-dist@${pdfjsLib.version}/build/pdf.worker.min.mjs`;

        const arrayBuffer = await file.arrayBuffer();
        const pdf = await pdfjsLib.getDocument({ data: arrayBuffer }).promise;
        let fullText = "";

        for (let i = 1; i <= pdf.numPages; i++) {
          const page = await pdf.getPage(i);
          const content = await page.getTextContent();
          const pageText = (content.items as PdfTextItem[])
            .map((item) => item.str ?? "")
            .join(" ");
          fullText += `${pageText}\n\n`;
        }
        extractedText = fullText.trim();
      }

      if (!extractedText.trim()) {
        setError({
          title: "No Readable Text Found",
          message: `"${file.name}" did not contain any extractable text${fileExt === "pdf" ? " (it may be a scanned image-only PDF)" : ""}.`,
          action: "Check the file contents, run OCR on scanned PDFs, or paste your text directly.",
          code: "FILE_EMPTY_TEXT",
          retryable: false,
        });
        return;
      }

      updateEvaluatorState({
        text: extractedText,
        uploadedFileName: file.name,
        interruptedByRefresh: false,
      });
      setNotice(`Loaded ${extractedText.trim().split(/\s+/).length.toLocaleString()} words from "${file.name}".`);
    } catch (err: unknown) {
      console.error("File upload parse error:", err);
      setError(classifyFileUploadError(file.name, fileExt, err));
    } finally {
      setIsParsingFile(false);
      if (fileInputRef.current) fileInputRef.current.value = "";
    }
  };

  const handleExportPDF = () => {
    window.print();
  };

  const handleCancelEvaluation = () => {
    userCancelledRef.current = true;
    abortControllerRef.current?.abort();
  };

  const handleEvaluate = async () => {
    setError(null);
    setNotice(null);

    const validationError = validateSubmissionText(text);
    if (validationError) {
      setError(validationError);
      return;
    }

    const backendUrl = process.env.NEXT_PUBLIC_BACKEND_URL?.trim().replace(/\/+$/, "");
    if (!backendUrl) {
      setError({
        title: "Backend URL Not Configured",
        message: "The NEXT_PUBLIC_BACKEND_URL environment variable is not set for this frontend deployment.",
        action: "Configure NEXT_PUBLIC_BACKEND_URL to point to your FastAPI evaluation service and redeploy.",
        code: "MISSING_BACKEND_URL",
        retryable: false,
      });
      return;
    }

    if (typeof navigator !== "undefined" && !navigator.onLine) {
      setError({
        title: "You Appear to Be Offline",
        message: "No internet connection detected. Your text has been saved locally.",
        action: "Reconnect to the internet and click Retry Evaluation.",
        code: "NETWORK_OFFLINE",
        retryable: true,
      });
      return;
    }

    const controller = new AbortController();
    abortControllerRef.current = controller;
    userCancelledRef.current = false;
    timedOutRef.current = false;

    const timeoutId = window.setTimeout(() => {
      timedOutRef.current = true;
      controller.abort();
    }, EVAL_TIMEOUT_MS);

    setLoadingStepIndex(0);
    updateEvaluatorState({
      step: "evaluating",
      interruptedByRefresh: false,
    });

    try {
      const res = await fetch(`${backendUrl}/evaluate`, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "ngrok-skip-browser-warning": "true",
        },
        body: JSON.stringify({
          thread_id: threadId,
          text: text.trim(),
        }),
        signal: controller.signal,
      });

      if (!res.ok) {
        const httpError = await parseHttpError(res);
        setError(httpError);
        updateEvaluatorState({ step: "idle" });
        return;
      }

      const contentType = res.headers.get("content-type") ?? "";
      let data: EvaluationApiResponse;
      try {
        data = (await res.json()) as EvaluationApiResponse;
      } catch {
        setError({
          title: "Unreadable Server Response",
          message: `Expected JSON from the evaluation server, but received ${contentType || "an invalid payload"} (a proxy or tunnel interstitial page may have intercepted the request).`,
          action: "Your draft is safe. Verify the backend tunnel/server is healthy and click Retry Evaluation.",
          code: "INVALID_RESPONSE",
          retryable: true,
        });
        updateEvaluatorState({ step: "idle" });
        return;
      }

      if (typeof data.scorecard !== "string" || !data.scorecard.trim()) {
        setError({
          title: "Incomplete Evaluation Response",
          message: "The server responded with HTTP 200 OK, but the scorecard field was empty or missing.",
          action: "Your draft is preserved. Click Retry Evaluation to run the pipeline again.",
          code: "EMPTY_SCORECARD",
          retryable: true,
        });
        updateEvaluatorState({ step: "idle" });
        return;
      }

      const parsedTags = Array.isArray(data.tags)
        ? data.tags.filter((item): item is string => typeof item === "string")
        : [];
      const parsedStatus = typeof data.status === "string" ? data.status : "passed";

      updateEvaluatorState({
        step: "complete",
        scorecard: data.scorecard,
        tags: parsedTags,
        evaluationStatus: parsedStatus,
        interruptedByRefresh: false,
      });
    } catch (err: unknown) {
      if (userCancelledRef.current) {
        updateEvaluatorState({ step: "idle" });
        setNotice("Evaluation cancelled. Your draft is preserved below.");
        return;
      }

      console.error("Evaluation fetch error:", err);
      setError(classifyFetchError(err, timedOutRef.current));
      updateEvaluatorState({ step: "idle" });
    } finally {
      window.clearTimeout(timeoutId);
      if (abortControllerRef.current === controller) {
        abortControllerRef.current = null;
      }
    }
  };

  return (
    <div className={isDarkMode ? "dark" : ""}>
      <main className="min-h-screen bg-neutral-50 dark:bg-neutral-950 p-4 sm:p-8 text-neutral-900 dark:text-neutral-100 font-sans transition-colors duration-200">
        <div className="max-w-4xl mx-auto space-y-6">
          {/* Header & Theme Toggle */}
          <header className="border-b border-neutral-200 dark:border-neutral-800 pb-4 print:hidden flex flex-col sm:flex-row sm:items-end justify-between gap-4">
            <div>
              <h1 className="text-3xl font-bold tracking-tight">
                Multi-Agent Engagement Evaluator
              </h1>
              <p className="text-sm text-neutral-500 dark:text-neutral-400 mt-1">
                Automated Discourse Analysis
                {hydrated && threadId ? ` • Session: ${threadId}` : ""}
              </p>
            </div>

            <div className="flex items-center gap-2 self-start sm:self-auto bg-white dark:bg-neutral-900 px-3 py-1.5 rounded-full border border-neutral-200 dark:border-neutral-800 shadow-sm">
              <Sun
                className={`w-4 h-4 ${
                  !isDarkMode ? "text-amber-500" : "text-neutral-400"
                }`}
              />
              <button
                type="button"
                onClick={toggleDarkMode}
                aria-label="Toggle dark mode"
                aria-pressed={isDarkMode}
                className="relative inline-flex h-5 w-10 items-center rounded-full bg-neutral-300 dark:bg-neutral-700 transition-colors focus:outline-none focus:ring-2 focus:ring-neutral-500"
              >
                <span className="sr-only">Toggle dark mode</span>
                <span
                  className={`${
                    isDarkMode ? "translate-x-6" : "translate-x-1"
                  } inline-block h-3 w-3 transform rounded-full bg-white transition-transform`}
                />
              </button>
              <Moon
                className={`w-4 h-4 ${
                  isDarkMode ? "text-blue-400" : "text-neutral-400"
                }`}
              />
            </div>
          </header>

          {/* Mid-evaluation Refresh Recovery Notice */}
          {interruptedByRefresh ? (
            <div
              role="status"
              className="p-4 bg-amber-50 dark:bg-amber-950/30 text-amber-900 dark:text-amber-200 rounded-lg border border-amber-200 dark:border-amber-800/60 print:hidden flex items-start justify-between gap-3"
            >
              <div className="flex items-start gap-3">
                <Info className="w-5 h-5 mt-0.5 shrink-0 text-amber-600 dark:text-amber-400" />
                <div className="text-sm space-y-1">
                  <p className="font-semibold">
                    Previous evaluation interrupted by page refresh
                  </p>
                  <p className="text-amber-800 dark:text-amber-300/90">
                    Your draft has been restored automatically. Click{" "}
                    <span className="font-medium">Run Evaluation</span> to
                    submit it again.
                  </p>
                </div>
              </div>
              <button
                type="button"
                onClick={() =>
                  updateEvaluatorState({ interruptedByRefresh: false })
                }
                aria-label="Dismiss notice"
                className="p-1 rounded hover:bg-amber-200/50 dark:hover:bg-amber-900/40 transition-colors"
              >
                <X className="w-4 h-4" />
              </button>
            </div>
          ) : null}

          {/* Storage Warning (if browser blocks localStorage or quota exceeded) */}
          {storageWarning ? (
            <div
              role="status"
              className="p-3 bg-neutral-100 dark:bg-neutral-900 text-neutral-700 dark:text-neutral-300 rounded-lg border border-neutral-200 dark:border-neutral-800 print:hidden flex items-center gap-2 text-xs"
            >
              <Info className="w-4 h-4 shrink-0 text-neutral-500" />
              <span>{storageWarning}</span>
            </div>
          ) : null}

          {/* Informational Notice */}
          {notice ? (
            <div
              role="status"
              className="p-3.5 bg-blue-50 dark:bg-blue-950/30 text-blue-900 dark:text-blue-200 rounded-lg border border-blue-200 dark:border-blue-800/50 print:hidden flex items-center justify-between gap-3 text-sm"
            >
              <div className="flex items-center gap-2.5">
                <Info className="w-4 h-4 shrink-0 text-blue-600 dark:text-blue-400" />
                <span>{notice}</span>
              </div>
              <button
                type="button"
                onClick={() => setNotice(null)}
                aria-label="Dismiss message"
                className="p-1 rounded hover:bg-blue-200/50 dark:hover:bg-blue-900/40 transition-colors"
              >
                <X className="w-4 h-4" />
              </button>
            </div>
          ) : null}

          {/* Specific, Actionable Error Banner */}
          {error ? (
            <div
              role="alert"
              className="p-4 bg-red-50 dark:bg-red-950/40 text-red-900 dark:text-red-200 rounded-lg border border-red-200 dark:border-red-800/60 print:hidden space-y-2.5"
            >
              <div className="flex items-start justify-between gap-3">
                <div className="flex items-start gap-3">
                  <AlertCircle className="w-5 h-5 mt-0.5 shrink-0 text-red-600 dark:text-red-400" />
                  <div className="space-y-1 text-sm">
                    <div className="flex flex-wrap items-center gap-2">
                      <p className="font-semibold">{error.title}</p>
                      <span className="text-[11px] font-mono px-1.5 py-0.5 rounded bg-red-100 dark:bg-red-900/60 text-red-700 dark:text-red-300 border border-red-200 dark:border-red-800">
                        {error.code}
                      </span>
                    </div>
                    <p className="text-red-800 dark:text-red-200/90">
                      {error.message}
                    </p>
                    {error.action ? (
                      <p className="text-red-700 dark:text-red-300/80 text-xs">
                        {error.action}
                      </p>
                    ) : null}
                  </div>
                </div>
                <button
                  type="button"
                  onClick={() => setError(null)}
                  aria-label="Dismiss error"
                  className="p-1 rounded hover:bg-red-200/50 dark:hover:bg-red-900/40 transition-colors shrink-0"
                >
                  <X className="w-4 h-4" />
                </button>
              </div>
              {error.retryable && step === "idle" && text.trim() ? (
                <div className="pl-8">
                  <button
                    type="button"
                    onClick={handleEvaluate}
                    className="inline-flex items-center gap-1.5 text-xs font-medium px-3 py-1.5 rounded-md bg-red-700 hover:bg-red-800 text-white transition-colors"
                  >
                    <RefreshCw className="w-3.5 h-3.5" />
                    Retry Evaluation
                  </button>
                </div>
              ) : null}
            </div>
          ) : null}

          {/* Step 1: Idle / Form */}
          {step === "idle" ? (
            <section className="bg-white dark:bg-neutral-900 p-6 rounded-xl shadow-sm border border-neutral-200 dark:border-neutral-800 print:hidden transition-colors">
              <div className="flex flex-wrap items-center justify-between gap-3 mb-4">
                <div className="flex items-center gap-2.5">
                  <h2 className="text-lg font-semibold">Target Text</h2>
                  {uploadedFileName ? (
                    <span className="inline-flex items-center gap-1 text-xs px-2 py-0.5 rounded-full bg-neutral-100 dark:bg-neutral-800 text-neutral-700 dark:text-neutral-300 border border-neutral-200 dark:border-neutral-700">
                      <FileText className="w-3 h-3" />
                      {uploadedFileName}
                    </span>
                  ) : null}
                </div>

                <div className="flex items-center gap-3">
                  <input
                    type="file"
                    accept=".txt,.md,.docx,.pdf"
                    className="hidden"
                    ref={fileInputRef}
                    onChange={handleFileUpload}
                    disabled={isParsingFile}
                  />
                  <button
                    type="button"
                    onClick={() => fileInputRef.current?.click()}
                    disabled={isParsingFile}
                    className="flex items-center gap-2 text-sm font-medium text-neutral-600 hover:text-black dark:text-neutral-400 dark:hover:text-white disabled:opacity-50 transition-colors"
                  >
                    {isParsingFile ? (
                      <Loader2 className="w-4 h-4 animate-spin" />
                    ) : (
                      <Upload className="w-4 h-4" />
                    )}
                    {isParsingFile
                      ? "Reading document..."
                      : "Upload Document (max. 2MB)"}
                  </button>

                  {text.length > 0 ? (
                    <button
                      type="button"
                      onClick={handleClearDraft}
                      className="flex items-center gap-1 text-sm text-neutral-500 hover:text-red-600 dark:text-neutral-400 dark:hover:text-red-400 transition-colors"
                    >
                      <Trash2 className="w-3.5 h-3.5" />
                      Clear
                    </button>
                  ) : null}
                </div>
              </div>

              <textarea
                aria-label="Academic text to evaluate"
                className={`w-full h-48 p-4 border bg-transparent rounded-md focus:ring-2 outline-none resize-y transition-colors duration-100 ${
                  isOverCharLimit
                    ? "border-red-400 dark:border-red-600 focus:ring-red-500"
                    : "border-neutral-200 dark:border-neutral-700 focus:ring-black dark:focus:ring-white"
                }`}
                placeholder="Paste the academic paragraph here, or upload a .txt, .md, .docx, or .pdf document..."
                value={text}
                onChange={(e) => handleTextChange(e.target.value)}
              />

              <div className="mt-4 flex flex-col sm:flex-row sm:items-center justify-between gap-3">
                <div className="flex flex-wrap items-center gap-3 text-xs text-neutral-500 dark:text-neutral-400">
                  <span>
                    {wordCount.toLocaleString()}{" "}
                    {wordCount === 1 ? "word" : "words"} •{" "}
                    <span
                      className={
                        isOverCharLimit
                          ? "text-red-600 dark:text-red-400 font-semibold"
                          : ""
                      }
                    >
                      {charCount.toLocaleString()} /{" "}
                      {MAX_TEXT_CHARS.toLocaleString()} chars
                    </span>
                  </span>
                  {hydrated && text.length > 0 && !storageWarning ? (
                    <span className="text-emerald-700 dark:text-emerald-400">
                      • Draft auto-saved
                    </span>
                  ) : null}
                  {text.trim().length > 0 &&
                  text.trim().length < MIN_TEXT_CHARS ? (
                    <span className="text-amber-600 dark:text-amber-400">
                      • Minimum {MIN_TEXT_CHARS} characters
                    </span>
                  ) : null}
                </div>

                <button
                  type="button"
                  onClick={handleEvaluate}
                  disabled={!text.trim() || isParsingFile || isOverCharLimit}
                  className="flex items-center justify-center gap-2 bg-black dark:bg-white text-white dark:text-black px-6 py-2 rounded-md hover:bg-neutral-700 dark:hover:bg-neutral-200 disabled:opacity-50 disabled:cursor-not-allowed transition-colors"
                >
                  <Play className="w-4 h-4" />
                  Run Evaluation
                </button>
              </div>
            </section>
          ) : null}

          {/* Step 2: Evaluating */}
          {step === "evaluating" ? (
            <section className="bg-white dark:bg-neutral-900 p-12 rounded-xl shadow-sm border border-neutral-200 dark:border-neutral-800 flex flex-col items-center justify-center text-center space-y-4 print:hidden transition-colors">
              <Loader2 className="w-10 h-10 animate-spin text-black dark:text-white" />
              <p className="text-lg font-medium text-neutral-700 dark:text-neutral-300 animate-pulse transition-all duration-300">
                {loadingMessage}
              </p>
              <p className="text-sm text-neutral-500 dark:text-neutral-400">
                Cold-starting the backend can take up to 1–2 minutes. Your input
                is saved locally.
              </p>
              <button
                type="button"
                onClick={handleCancelEvaluation}
                className="mt-2 inline-flex items-center gap-1.5 text-sm px-4 py-1.5 rounded-md border border-neutral-300 dark:border-neutral-700 text-neutral-700 dark:text-neutral-300 hover:bg-neutral-100 dark:hover:bg-neutral-800 transition-colors"
              >
                <X className="w-4 h-4" />
                Cancel
              </button>
            </section>
          ) : null}

          {/* Step 3: Complete */}
          {step === "complete" ? (
            <section
              className={`${
                isRejectedResult
                  ? "bg-amber-50 dark:bg-neutral-900 border-amber-200 dark:border-amber-900/60"
                  : "bg-green-50 dark:bg-neutral-900 border-green-200 dark:border-neutral-800"
              } border p-6 rounded-xl print:border-none print:bg-white print:p-0 transition-colors`}
            >
              <h2
                className={`text-xl font-semibold mb-6 flex items-center gap-2 print:text-black ${
                  isRejectedResult
                    ? "text-amber-900 dark:text-amber-400"
                    : "text-green-900 dark:text-green-400"
                }`}
              >
                {isRejectedResult ? (
                  <ShieldAlert className="w-6 h-6 text-amber-600 dark:text-amber-500 print:hidden" />
                ) : (
                  <CheckCircle className="w-6 h-6 text-green-600 dark:text-green-500 print:hidden" />
                )}
                {isRejectedResult
                  ? "Submission Flagged by Guardrail"
                  : "Final Aggregated Scorecard"}
              </h2>

              <div
                id="scorecard-container"
                className="bg-white dark:bg-neutral-950 p-8 rounded-md border border-neutral-200 dark:border-neutral-800 print:border-none print:p-0 transition-colors"
              >
                <div className="text-neutral-800 dark:text-neutral-200 prose prose-neutral dark:prose-invert max-w-none">
                  <ReactMarkdown>{scorecard}</ReactMarkdown>
                </div>

                {!isRejectedResult ? (
                  <div className="mt-8 border-t border-gray-200 dark:border-neutral-800 pt-6">
                    <h3 className="text-lg font-semibold text-green-900 dark:text-green-400 mb-4 flex items-center gap-2 print:text-black">
                      <Target className="w-5 h-5 text-green-600 dark:text-green-500 print:hidden" />
                      Discourse Span Analysis
                    </h3>
                    <div className="space-y-2 text-sm font-mono">
                      {tags.length > 0 ? (
                        tags.map((tag, index) => (
                          <div
                            key={`${tag}-${index}`}
                            className="p-3 rounded-md border bg-blue-50 border-blue-200 text-blue-900 dark:bg-blue-900/20 dark:border-blue-800/50 dark:text-blue-300 print:border-gray-300 print:bg-transparent print:text-black transition-colors"
                          >
                            {tag}
                          </div>
                        ))
                      ) : (
                        <div className="p-3 rounded-md border bg-gray-50 border-gray-200 text-gray-800 dark:bg-neutral-800 dark:border-neutral-700 dark:text-neutral-300 print:border-gray-300 print:bg-transparent print:text-black transition-colors">
                          No markers exceeded the confidence threshold.
                        </div>
                      )}
                    </div>
                  </div>
                ) : null}
              </div>

              <div className="mt-6 flex flex-wrap justify-end gap-3 print:hidden">
                {!isRejectedResult ? (
                  <button
                    type="button"
                    onClick={handleExportPDF}
                    className="flex items-center gap-2 bg-white dark:bg-neutral-800 border border-neutral-200 dark:border-neutral-700 text-black dark:text-white px-5 py-2 rounded-md hover:bg-neutral-50 dark:hover:bg-neutral-700 transition-colors"
                  >
                    <Download className="w-4 h-4" />
                    Download PDF
                  </button>
                ) : null}
                <button
                  type="button"
                  onClick={() => {
                    setError(null);
                    setNotice(null);
                    updateEvaluatorState({ step: "idle" });
                  }}
                  className="flex items-center gap-2 bg-white dark:bg-neutral-800 border border-neutral-200 dark:border-neutral-700 text-black dark:text-white px-5 py-2 rounded-md hover:bg-neutral-50 dark:hover:bg-neutral-700 transition-colors"
                >
                  <Pencil className="w-4 h-4" />
                  Edit & Re-evaluate
                </button>
                <button
                  type="button"
                  onClick={() => {
                    setError(null);
                    setNotice(null);
                    resetEvaluatorSession();
                  }}
                  className="bg-black dark:bg-white text-white dark:text-black px-5 py-2 rounded-md hover:bg-neutral-800 dark:hover:bg-neutral-200 transition-colors"
                >
                  Evaluate New Submission
                </button>
              </div>
            </section>
          ) : null}
        </div>
      </main>
    </div>
  );
}
