export const GENERATION_CONFIRMATION_TIMEOUT_MS = 5 * 60 * 1000;
export const GENERATION_QUEUE_TIMEOUT_MS = 20 * 60 * 1000;
export const GENERATION_STATUS_REQUEST_TIMEOUT_MS = 20_000;
export const GENERATION_TIMEOUT_CANCELED_MESSAGE =
  "任务超时已取消，本站未扣积分。供应商处理结果尚未确认，请查看历史记录或联系客服。";
export const GENERATION_UNCONFIRMED_MESSAGE =
  "生成结果尚未确认，已停止等待动画。请查询结果或查看历史记录，暂勿重复生成。";

export type GenerationTaskResult = {
  taskId: string;
  status: string;
  resultImageUrl?: string | null;
  deductionStatus?: string | null;
  historyId?: string | null;
  errorMessage?: string | null;
  errorCode?: string | null;
};

export function isGenerationConfirmationOverdue(
  startedAt: string | null | undefined,
  now = Date.now(),
): boolean {
  const started = Date.parse(startedAt ?? "");
  return Number.isFinite(started) && now - started >= GENERATION_CONFIRMATION_TIMEOUT_MS;
}

export function isGenerationTaskExpired(
  task: {
    status: string;
    started_at?: string | null;
    created_at: string;
    deduction_status: string;
    deduction_id?: string | null;
    result_image_url?: string | null;
    result_payload?: unknown;
  },
  now = Date.now(),
): boolean {
  if (
    task.deduction_status !== "not_charged" ||
    task.deduction_id ||
    task.result_image_url ||
    (task.status !== "running" && task.status !== "queued")
  )
    return false;
  const started = Date.parse(
    task.status === "running" ? (task.started_at ?? task.created_at) : task.created_at,
  );
  const timeout =
    task.status === "running" ? GENERATION_CONFIRMATION_TIMEOUT_MS : GENERATION_QUEUE_TIMEOUT_MS;
  return Number.isFinite(started) && now - started >= timeout;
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
