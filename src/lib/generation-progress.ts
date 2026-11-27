type ProgressStage = "submitting" | "queued" | "rendering" | "polling";

export type GenerationProgressInput = {
  stage?: ProgressStage;
  taskId?: string;
  elapsedSec?: number;
  initialPos?: number;
  renderBudget?: number;
  imageLoading?: boolean;
  complete?: boolean;
};

export type GenerationProgressDisplay = {
  taskId: string | null;
  startedAt: number;
  renderStartedAt: number | null;
  imageLoadingStartedAt: number | null;
  elapsedSec: number;
  stage: ProgressStage;
  queuePos: number;
  percent: number;
};

export function advanceGenerationProgress(
  previous: GenerationProgressDisplay | null,
  input: GenerationProgressInput,
  now: number,
): GenerationProgressDisplay {
  const newTask = previous?.taskId && input.taskId && previous.taskId !== input.taskId;
  const current = newTask ? null : previous;
  const reportedElapsed = Math.max(0, input.elapsedSec ?? 0);
  const startedAt = Math.min(current?.startedAt ?? now, now - reportedElapsed * 1000);
  const elapsedSec = Math.max(current?.elapsedSec ?? 0, reportedElapsed, (now - startedAt) / 1000);
  const stage = input.stage ?? current?.stage ?? "submitting";
  const renderStartedAt =
    current?.renderStartedAt ??
    (stage === "rendering" || input.imageLoading || input.complete ? now : null);
  const imageLoadingStartedAt = current?.imageLoadingStartedAt ?? (input.imageLoading ? now : null);
  const initialPos = Math.max(1, input.initialPos ?? 5);
  const queuePos =
    renderStartedAt !== null ? 0 : Math.max(1, initialPos - Math.floor(elapsedSec / 1.6));

  let estimate = Math.min(25, 8 + elapsedSec * 4);
  if (stage === "queued" || stage === "polling") {
    estimate = Math.min(60, 15 + (1 - queuePos / initialPos) * 45);
  }
  if (renderStartedAt !== null) {
    const renderElapsed = Math.max(0, (now - renderStartedAt) / 1000);
    const budget = Math.max(12, (input.renderBudget ?? 12) * 2);
    estimate = 60 + 38 * (1 - Math.exp(-renderElapsed / budget));
  }
  if (input.imageLoading && imageLoadingStartedAt !== null) {
    estimate = Math.max(estimate, 95 + (now - imageLoadingStartedAt) / 4000);
  }

  return {
    taskId: input.taskId ?? current?.taskId ?? null,
    startedAt,
    renderStartedAt,
    imageLoadingStartedAt,
    elapsedSec,
    stage,
    queuePos,
    // Only the image load event may complete the animation.
    percent: input.complete ? 100 : Math.min(99, Math.max(current?.percent ?? 8, estimate)),
  };
}
