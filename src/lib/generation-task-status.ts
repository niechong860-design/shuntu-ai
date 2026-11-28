export const GENERATION_CONFIRMATION_TIMEOUT_MS = 5 * 60 * 1000;
export const GENERATION_STATUS_REQUEST_TIMEOUT_MS = 20_000;
export const GENERATION_UNCONFIRMED_MESSAGE =
  "生成结果尚未确认，已停止等待动画。请查询结果或查看历史记录，暂勿重复生成。";

export type GenerationTaskResult = {
  taskId: string;
  status: string;
  resultImageUrl?: string | null;
  deductionStatus?: string | null;
  historyId?: string | null;
  errorMessage?: string | null;
};

export function isGenerationConfirmationOverdue(
  startedAt: string | null | undefined,
  now = Date.now(),
): boolean {
  const started = Date.parse(startedAt ?? "");
  return Number.isFinite(started) && now - started >= GENERATION_CONFIRMATION_TIMEOUT_MS;
}

export function generationTaskDisplayStatus(
  task: GenerationTaskResult,
): "done" | "failed" | "unconfirmed" | "generating" | null {
  if (task.status === "succeeded") {
    if (task.deductionStatus !== "charged" || !task.historyId) return "failed";
    return task.resultImageUrl ? "done" : "unconfirmed";
  }
  if (task.status === "failed" || task.status === "canceled") return "failed";
  if (task.status === "unconfirmed") return "unconfirmed";
  if (task.status === "running") return "generating";
  return null;
}

export function isGenerationSubmissionUnconfirmed(error: unknown): boolean {
  if (!(error instanceof Error)) return false;
  return (
    ["AbortError", "TimeoutError", "TypeError"].includes(error.name) ||
    /fetch failed|network|connection|socket|response.*(?:closed|aborted|lost)/i.test(error.message)
  );
}

export async function waitForGenerationStatus<T>(
  request: Promise<T>,
  timeoutMs = GENERATION_STATUS_REQUEST_TIMEOUT_MS,
): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      request,
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(new Error("GENERATION_STATUS_TIMEOUT")), timeoutMs);
      }),
    ]);
  } finally {
    clearTimeout(timer);
  }
}
