export interface AppError {
  title: string;
  message: string;
  action?: string;
  code: string;
  retryable?: boolean;
}

export const MAX_TEXT_CHARS = 50_000;
export const MIN_TEXT_CHARS = 20;
export const MAX_FILE_SIZE_BYTES = 2 * 1024 * 1024;
export const EVAL_TIMEOUT_MS = 150_000;

export function validateSubmissionText(text: string): AppError | null {
  const trimmed = text.trim();
  if (!trimmed) {
    return {
      title: "Empty Submission",
      message: "There is no text to evaluate yet.",
      action: "Paste an academic paragraph or upload a .txt, .md, .docx, or .pdf file.",
      code: "EMPTY_TEXT",
      retryable: false,
    };
  }
  if (trimmed.length < MIN_TEXT_CHARS) {
    return {
      title: "Submission Too Short",
      message: `Your input is ${trimmed.length} characters. At least ${MIN_TEXT_CHARS} characters are needed for rhetorical and discourse analysis.`,
      action: "Add a full sentence or paragraph and try again.",
      code: "TEXT_TOO_SHORT",
      retryable: false,
    };
  }
  if (trimmed.length > MAX_TEXT_CHARS) {
    return {
      title: "Submission Exceeds Character Limit",
      message: `Your input is ${trimmed.length.toLocaleString()} characters, exceeding the ${MAX_TEXT_CHARS.toLocaleString()}-character maximum.`,
      action: "Shorten the text or evaluate one section at a time.",
      code: "TEXT_TOO_LONG",
      retryable: false,
    };
  }
  return null;
}

interface BackendErrorPayload {
  detail?: unknown;
  message?: unknown;
  error?: unknown;
}

function extractServerDetail(payload: unknown): string | null {
  if (!payload || typeof payload !== "object") return null;
  const obj = payload as BackendErrorPayload;

  if (typeof obj.detail === "string" && obj.detail.trim()) {
    return obj.detail.trim();
  }
  if (Array.isArray(obj.detail) && obj.detail.length > 0) {
    const messages = obj.detail
      .map((item) => {
        if (item && typeof item === "object" && "msg" in item) {
          const loc = Array.isArray((item as { loc?: unknown }).loc)
            ? (item as { loc: unknown[] }).loc.filter((part) => part !== "body").join(".")
            : "";
          const msg = String((item as { msg: unknown }).msg);
          return loc ? `${loc}: ${msg}` : msg;
        }
        return typeof item === "string" ? item : null;
      })
      .filter((v): v is string => Boolean(v));
    if (messages.length > 0) return messages.join("; ");
  }
  if (typeof obj.message === "string" && obj.message.trim()) {
    return obj.message.trim();
  }
  if (typeof obj.error === "string" && obj.error.trim()) {
    return obj.error.trim();
  }
  return null;
}

export async function parseHttpError(res: Response): Promise<AppError> {
  const status = res.status;
  const contentType = res.headers.get("content-type") ?? "";
  let detail: string | null = null;

  try {
    if (contentType.includes("application/json")) {
      const json: unknown = await res.json();
      detail = extractServerDetail(json);
    } else {
      const text = (await res.text()).trim();
      // Only show short non-HTML text snippets directly
      if (text && !text.startsWith("<") && text.length <= 240) {
        detail = text;
      }
    }
  } catch {
    // Ignore body parse failure; fall back to status-specific guidance
  }

  switch (status) {
    case 400:
    case 422:
      return {
        title: `Invalid Submission (HTTP ${status})`,
        message: detail ?? "The server rejected the submitted input format.",
        action: "Review your text and try submitting again.",
        code: `HTTP_${status}`,
        retryable: false,
      };
    case 401:
    case 403:
      return {
        title: `Authorization Error (HTTP ${status})`,
        message: detail ?? "The evaluation backend rejected this request as unauthorized.",
        action: "Verify the backend service permissions and environment configuration.",
        code: `HTTP_${status}`,
        retryable: false,
      };
    case 404:
      return {
        title: "Evaluation Endpoint Not Found (HTTP 404)",
        message: detail ?? "The configured backend URL did not expose POST /evaluate.",
        action: "Verify NEXT_PUBLIC_BACKEND_URL points to the running FastAPI service.",
        code: "HTTP_404",
        retryable: false,
      };
    case 413:
      return {
        title: "Submission Too Large (HTTP 413)",
        message: detail ?? "The submitted text exceeded the server's maximum payload size.",
        action: "Shorten your document and submit a smaller section.",
        code: "HTTP_413",
        retryable: false,
      };
    case 429:
      return {
        title: "Rate Limit Reached (HTTP 429)",
        message: detail ?? "The upstream AI model temporarily rate-limited evaluation requests.",
        action: "Wait 30–60 seconds, then click Retry Evaluation.",
        code: "HTTP_429",
        retryable: true,
      };
    case 502:
    case 503:
    case 504:
      return {
        title: `Backend Temporarily Unavailable (HTTP ${status})`,
        message: detail ?? "The evaluation server is waking up, restarting, or timed out upstream.",
        action: "Your draft is saved. Wait a few seconds and click Retry Evaluation.",
        code: `HTTP_${status}`,
        retryable: true,
      };
    default:
      return {
        title: `Server Error (HTTP ${status})`,
        message: detail ?? `The backend responded with HTTP ${status} (${res.statusText || "Unexpected error"}).`,
        action: "Your draft is preserved. Try again, or check the backend logs if this persists.",
        code: `HTTP_${status}`,
        retryable: status >= 500,
      };
  }
}

export function classifyFetchError(err: unknown, timedOut: boolean): AppError {
  if (timedOut) {
    return {
      title: "Evaluation Timed Out",
      message: `The server did not respond within ${Math.round(EVAL_TIMEOUT_MS / 1000)} seconds.`,
      action: "If the backend was cold-starting from sleep, it should be warm now—click Retry Evaluation.",
      code: "REQUEST_TIMEOUT",
      retryable: true,
    };
  }

  if (typeof navigator !== "undefined" && !navigator.onLine) {
    return {
      title: "You Appear to Be Offline",
      message: "No internet connection was detected while sending your evaluation.",
      action: "Reconnect to the internet and click Retry Evaluation—your draft is saved locally.",
      code: "NETWORK_OFFLINE",
      retryable: true,
    };
  }

  if (err instanceof TypeError) {
    return {
      title: "Cannot Reach Evaluation Server",
      message: "The browser could not connect to the backend service (it may be offline, restarting, or blocked by CORS/network policy).",
      action: "Your draft is safe. Wait a moment and click Retry Evaluation.",
      code: "NETWORK_UNREACHABLE",
      retryable: true,
    };
  }

  if (err instanceof Error && err.message.trim()) {
    return {
      title: "Evaluation Request Failed",
      message: err.message,
      action: "Your draft is preserved. Click Retry Evaluation to try again.",
      code: "CLIENT_ERROR",
      retryable: true,
    };
  }

  return {
    title: "Unexpected Evaluation Failure",
    message: "The evaluation request failed before a response could be processed.",
    action: "Your draft is preserved. Click Retry Evaluation to try again.",
    code: "UNKNOWN_ERROR",
    retryable: true,
  };
}

export function classifyFileUploadError(fileName: string, fileExt: string | undefined, err: unknown): AppError {
  const errName = err instanceof Error ? err.name : "";
  const errMsg = err instanceof Error ? err.message : "";

  if (fileExt === "pdf") {
    if (errName === "PasswordException" || /password/i.test(errMsg)) {
      return {
        title: "Password-Protected PDF",
        message: `"${fileName}" is encrypted and requires a password to open.`,
        action: "Remove password protection from the PDF or paste the text directly.",
        code: "PDF_PASSWORD_PROTECTED",
        retryable: false,
      };
    }
    if (errName === "InvalidPDFException" || /invalid pdf/i.test(errMsg)) {
      return {
        title: "Corrupted or Invalid PDF",
        message: `"${fileName}" could not be parsed as a valid PDF document.`,
        action: "Re-export the PDF or upload a .docx or .txt file instead.",
        code: "PDF_INVALID",
        retryable: false,
      };
    }
    if (/worker|fetch|network/i.test(errMsg)) {
      return {
        title: "PDF Parser Worker Failed to Load",
        message: `Could not load the PDF reader worker while opening "${fileName}".`,
        action: "Check your internet connection and retry, or upload a .docx / .txt file.",
        code: "PDF_WORKER_LOAD_FAILED",
        retryable: false,
      };
    }
    return {
      title: "Could Not Extract Text from PDF",
      message: errMsg ? `Failed to read "${fileName}": ${errMsg}` : `Failed to extract text from "${fileName}".`,
      action: "Ensure the PDF is not damaged or paste the text directly.",
      code: "PDF_PARSE_ERROR",
      retryable: false,
    };
  }

  if (fileExt === "docx") {
    return {
      title: "Could Not Read Word Document",
      message: errMsg
        ? `"${fileName}" could not be parsed as a valid .docx archive (${errMsg}).`
        : `"${fileName}" appears corrupted or is not a valid .docx file.`,
      action: "Re-save the document as .docx or copy and paste the text directly.",
      code: "DOCX_PARSE_ERROR",
      retryable: false,
    };
  }

  return {
    title: "File Read Failed",
    message: errMsg ? `Could not read "${fileName}": ${errMsg}` : `Could not read "${fileName}".`,
    action: "Check that the file is readable and try uploading again.",
    code: "FILE_READ_ERROR",
    retryable: false,
  };
}
