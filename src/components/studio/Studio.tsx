import { lazy, Suspense, useEffect, useRef, useState } from "react";
import { useServerFn } from "@tanstack/react-start";
import { ControlPanel, type GenProgress } from "./ControlPanel";
import { Canvas, type GeneratedImageResult } from "./Canvas";
import { TopBar } from "./TopBar";
import { TaskFloatingPanel, type FloatingTask } from "./TaskFloatingPanel";
import { useAuth } from "@/hooks/use-auth";
import {
  cancelGenerationTask,
  cancelMyQueuedGenerationTasks,
  createGenerationTask,
  getMyGenerationHistory,
  getMyGenerationTasks,
  pollGenerationTask,
  startGenerationTask,
} from "@/lib/admin.functions";
import { getCachedHistoryFirstPage, setCachedHistoryFirstPage } from "@/lib/history-metadata-cache";
import { toast } from "sonner";

const AnnouncementCenter = lazy(() =>
  import("./AnnouncementCenter").then((m) => ({ default: m.AnnouncementCenter })),
);
const AuthModal = lazy(() =>
  import("@/components/auth/AuthModal").then((m) => ({ default: m.AuthModal })),
);
const GPT_IMAGE_2_BACKUP_MODEL_KEY = "gpt_image_2_backup";

const latestResultStorageKey = (userId: string) => `shuntu:studio:last-result:${userId}`;

type StoredLatestResult = {
  url: string;
  prompt: string;
  modelName: string;
};

type RetryPrefill = {
  nonce: number;
  prompt: string;
  modelKey?: string;
  inputParams?: Record<string, unknown>;
};

type ReuseSource = {
  prompt: string;
  modelKey?: string;
  inputParams?: Record<string, unknown>;
};

function getReusableReferenceImages(inputParams?: Record<string, unknown>) {
  return Array.isArray(inputParams?.referenceImages)
    ? inputParams.referenceImages.filter(
        (url): url is string => typeof url === "string" && /^https?:\/\//i.test(url),
      )
    : [];
}

function writeSessionJson(key: string, value: unknown) {
  if (typeof window === "undefined") return;
  try {
    window.sessionStorage.setItem(key, JSON.stringify(value));
  } catch {
    // Session storage is best-effort UI state only.
  }
}

function saveSessionLatestResult(userId: string, result: StoredLatestResult) {
  if (!result.url) return;
  writeSessionJson(latestResultStorageKey(userId), result);
}

function getActiveQueueTask(tasks: FloatingTask[]) {
  return (
    tasks.find((task) => task.status === "generating") ??
    tasks.find((task) => task.status === "submitting") ??
    tasks.find((task) => task.status === "waiting") ??
    null
  );
}

function displayQueuePosition(taskId: string): number {
  let hash = 0;
  for (const char of taskId) hash = (hash * 31 + char.charCodeAt(0)) | 0;
  return 5 + (Math.abs(hash) % 14);
}

function getQueueProgress(task: FloatingTask): GenProgress {
  const displayAsGenerating =
    task.status === "generating" ||
    (task.status === "submitting" && task.modelKey === GPT_IMAGE_2_BACKUP_MODEL_KEY);

  if (displayAsGenerating) {
    return {
      stage: "rendering",
      attempt: 0,
      elapsedSec: 0,
      taskId: task.id,
      message: "AI 正在生成图片，请稍候...",
      initialPos: displayQueuePosition(task.id),
      renderBudget: 12,
    };
  }

  if (task.status === "submitting") {
    return {
      stage: "submitting",
      attempt: 0,
      elapsedSec: 0,
      taskId: task.id,
      message: "正在提交任务到生成队列...",
      initialPos: displayQueuePosition(task.id),
      renderBudget: 12,
    };
  }

  return {
    stage: "queued",
    attempt: 0,
    elapsedSec: 0,
    taskId: task.id,
    message: "任务已加入队列，等待开始生成...",
    initialPos: displayQueuePosition(task.id),
    renderBudget: 12,
  };
}

export function Studio() {
  const { session, profile, loading, refreshProfile } = useAuth();
  const fetchGenerationTasks = useServerFn(getMyGenerationTasks);
  const fetchHistory = useServerFn(getMyGenerationHistory);
  const createTask = useServerFn(createGenerationTask);
  const cancelTask = useServerFn(cancelGenerationTask);
  const cancelQueuedTasks = useServerFn(cancelMyQueuedGenerationTasks);
  const startTask = useServerFn(startGenerationTask);
  const pollTask = useServerFn(pollGenerationTask);
  const [generating, setGenerating] = useState(false);
  const [generatedUrl, setGeneratedUrl] = useState<string | null>(null);
  const [generatedResults, setGeneratedResults] = useState<GeneratedImageResult[]>([]);
  const [generatedImageDragToken, setGeneratedImageDragToken] = useState<string | null>(null);
  const [currentHistoryId, setCurrentHistoryId] = useState<string | null>(null);
  const [generatedUrlSource, setGeneratedUrlSource] = useState<"result" | "history" | null>(null);
  const [currentPrompt, setCurrentPrompt] = useState<string>("");
  const [currentModel, setCurrentModel] = useState<string>("");
  const [historyOpen, setHistoryOpen] = useState(false);
  const [forceAuth, setForceAuth] = useState(false);
  const [announcementsOpen, setAnnouncementsOpen] = useState(false);
  const [progress, setProgress] = useState<GenProgress | null>(null);
  const [adminTasks, setAdminTasks] = useState<FloatingTask[]>([]);
  const [adminPrimaryTaskInBatch, setAdminPrimaryTaskInBatch] = useState(false);
  const [adminPreparingNextTask, setAdminPreparingNextTask] = useState(false);
  const [startingTaskIds, setStartingTaskIds] = useState<string[]>([]);
  const [cancelingTaskIds, setCancelingTaskIds] = useState<string[]>([]);
  const [retryingTaskIds, setRetryingTaskIds] = useState<string[]>([]);
  const [retryPrefill, setRetryPrefill] = useState<RetryPrefill | null>(null);
  const [reusePrefill, setReusePrefill] = useState<RetryPrefill | null>(null);
  const [currentReuseSource, setCurrentReuseSource] = useState<ReuseSource | null>(null);
  const [referenceResetToken, setReferenceResetToken] = useState(0);
  const pollingTaskIdsRef = useRef<Set<string>>(new Set());

  // History is non-critical: fetch only metadata once the authenticated UI is idle.
  useEffect(() => {
    const userId = session?.user.id;
    if (!userId || loading || getCachedHistoryFirstPage(userId)) return;
    let cancelled = false;
    const schedule =
      typeof window !== "undefined" && "requestIdleCallback" in window
        ? (
            window as Window & {
              requestIdleCallback: (cb: () => void, opts?: { timeout: number }) => number;
            }
          ).requestIdleCallback
        : (cb: () => void) => window.setTimeout(cb, 1200);
    const idleId = schedule(
      async () => {
        if (cancelled) return;
        try {
          const page = await fetchHistory({ data: { limit: 20, offset: 0 } });
          if (!cancelled && session?.user.id === userId) {
            setCachedHistoryFirstPage(
              userId,
              page as Parameters<typeof setCachedHistoryFirstPage>[1],
            );
          }
        } catch {
          // Prefetch is best-effort and must never affect the main UI.
        }
      },
      { timeout: 5000 },
    );
    return () => {
      cancelled = true;
      if ("cancelIdleCallback" in window && typeof idleId === "number") {
        (window as Window & { cancelIdleCallback?: (id: number) => void }).cancelIdleCallback?.(
          idleId,
        );
      } else {
        window.clearTimeout(idleId as number);
      }
    };
  }, [fetchHistory, loading, session?.user.id]);
  const adminActiveTaskCount = adminTasks.filter(
    (task) =>
      task.status === "waiting" || task.status === "submitting" || task.status === "generating",
  ).length;
  const adminBatchHasContext = generating || adminActiveTaskCount > 0 || adminPreparingNextTask;
  const effectiveCurrentBatchTaskCount = adminBatchHasContext
    ? adminTasks.length + (adminPrimaryTaskInBatch ? 1 : 0)
    : 0;
  const canPrepareNextAdminTask =
    !!session &&
    !adminPreparingNextTask &&
    effectiveCurrentBatchTaskCount < 4 &&
    (generating || adminActiveTaskCount > 0);
  const activeQueueTask = getActiveQueueTask(adminTasks);
  const hasVisibleResult = !!generatedUrl && generatedUrlSource === "result";
  const shouldShowQueueLoadingOnCanvas = !!activeQueueTask && !hasVisibleResult;
  const queueProgress = activeQueueTask ? getQueueProgress(activeQueueTask) : null;

  const trimPanelTasks = (tasks: FloatingTask[]) => {
    const queueTasks = tasks.filter(
      (task) =>
        task.status === "waiting" || task.status === "submitting" || task.status === "generating",
    );
    const recentTasks = tasks.filter(
      (task) =>
        task.status !== "waiting" && task.status !== "submitting" && task.status !== "generating",
    );
    return [...queueTasks, ...recentTasks].slice(0, 4);
  };

  const rememberLatestResult = (url: string, prompt: string, modelName: string) => {
    const userId = session?.user?.id;
    if (!userId) return;
    saveSessionLatestResult(userId, { url, prompt, modelName });
  };

  const prepareCanvasForNewTask = (
    task?: Pick<FloatingTask, "id" | "title" | "status" | "prompt" | "modelName">,
    options: { clearCurrentResult?: boolean } = {},
  ) => {
    setCurrentHistoryId(null);
    const shouldClearDisplay = options.clearCurrentResult ?? generatedUrlSource !== "result";
    if (!shouldClearDisplay) return;

    setGeneratedUrl(null);
    setGeneratedResults([]);
    setGeneratedUrlSource(null);
    if (!task) {
      setProgress(null);
      return;
    }
    setCurrentPrompt(task.prompt ?? task.title ?? "");
    setCurrentModel(task.modelName ?? "");
    setProgress(getQueueProgress(task as FloatingTask));
  };

  const mapRecoveredTaskStatus = (
    status: string,
    deductionStatus?: string | null,
    deductionId?: string | null,
  ): FloatingTask["status"] => {
    if (status === "queued") return "waiting";
    if (status === "running") return "generating";
    if (status === "succeeded")
      return deductionStatus === "charged" && !!deductionId ? "done" : "failed";
    if (status === "failed") return "failed";
    if (status === "canceled") return "failed";
    return "waiting";
  };

  useEffect(() => {
    setGeneratedUrl(null);
    setGeneratedImageDragToken(null);
    setCurrentHistoryId(null);
    setGeneratedUrlSource(null);
    setCurrentPrompt("");
    setCurrentModel("");
    setProgress(null);
    setAdminTasks([]);
    setAdminPrimaryTaskInBatch(false);
    setAdminPreparingNextTask(false);
    setStartingTaskIds([]);
    setCancelingTaskIds([]);
    setRetryingTaskIds([]);
    setRetryPrefill(null);
    setReusePrefill(null);
    setCurrentReuseSource(null);
    setReferenceResetToken(0);
    pollingTaskIdsRef.current.clear();
  }, [session?.user?.id]);

  useEffect(() => {
    if (!generatedUrl) {
      setGeneratedImageDragToken(null);
      return;
    }
    setGeneratedImageDragToken(
      typeof crypto !== "undefined" && typeof crypto.randomUUID === "function"
        ? crypto.randomUUID()
        : `generated-${Date.now()}-${Math.random().toString(36).slice(2, 10)}`,
    );
  }, [generatedUrl]);

  useEffect(() => {
    let cancelled = false;
    if (!session) {
      setAdminTasks([]);
      setAdminPrimaryTaskInBatch(false);
      setAdminPreparingNextTask(false);
      setStartingTaskIds([]);
      setCancelingTaskIds([]);
      setRetryingTaskIds([]);
      setRetryPrefill(null);
      setReusePrefill(null);
      setCurrentReuseSource(null);
      setReferenceResetToken(0);
      pollingTaskIdsRef.current.clear();
      return;
    }
    fetchGenerationTasks({})
      .then((res) => {
        if (cancelled) return;
        const recovered = (res?.items ?? [])
          .map(
            (task: {
              id: string;
              prompt: string | null;
              modelId: string;
              status: string;
              inputParams?: Record<string, unknown> | null;
              resultImageUrl?: string | null;
              deductionStatus?: string | null;
              deductionId?: string | null;
              errorMessage?: string | null;
            }) => {
              const promptTitle = task.prompt?.trim().slice(0, 20);
              return {
                id: task.id,
                title: promptTitle || task.modelId || "生成任务",
                status: mapRecoveredTaskStatus(task.status, task.deductionStatus, task.deductionId),
                prompt: task.prompt ?? "",
                modelKey: task.modelId,
                modelName: task.modelId,
                inputParams: task.inputParams ?? {},
                resultImageUrl: task.resultImageUrl ?? null,
                errorMessage: task.errorMessage ?? null,
              };
            },
          )
          .slice(0, 4);
        const trimmed = trimPanelTasks(recovered);
        setAdminTasks(trimmed);
        const activeTask = getActiveQueueTask(trimmed);
        if (activeTask) {
          setGeneratedUrl(null);
          setGeneratedResults([]);
          setCurrentHistoryId(null);
          setGeneratedUrlSource(null);
          setCurrentPrompt(activeTask.prompt ?? activeTask.title ?? "");
          setCurrentModel(activeTask.modelName ?? "");
          setProgress(getQueueProgress(activeTask));
        }
      })
      .catch((error) => {
        console.warn("[generation-tasks] restore failed", error);
        if (!cancelled) {
          setAdminTasks([]);
        }
      });

    return () => {
      cancelled = true;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [session?.user?.id]);

  useEffect(() => {
    if (!session) return;
    const runningTaskIds = adminTasks
      .filter((task) => task.status === "generating")
      .map((task) => task.id);
    if (runningTaskIds.length === 0) return;

    let cancelled = false;
    const timer = window.setInterval(() => {
      for (const taskId of runningTaskIds) {
        if (pollingTaskIdsRef.current.has(taskId)) continue;
        pollingTaskIdsRef.current.add(taskId);
        pollTask({ data: { taskId } })
          .then((taskResult) => {
            if (cancelled) return;
            const task = taskResult as {
              taskId: string;
              status: string;
              resultImageUrl?: string | null;
              deductionStatus?: string | null;
              historyId?: string | null;
              errorMessage?: string | null;
            };
            if (
              task.status === "succeeded" &&
              task.deductionStatus === "charged" &&
              !!task.historyId
            ) {
              const matchedTask = adminTasks.find((item) => item.id === task.taskId);
              setAdminTasks((tasks) =>
                trimPanelTasks(
                  tasks.map((item) =>
                    item.id === task.taskId
                      ? {
                          ...item,
                          status: "done" as const,
                          resultImageUrl: task.resultImageUrl ?? item.resultImageUrl ?? null,
                        }
                      : item,
                  ),
                ),
              );
              setGeneratedResults((results) =>
                results.map((result) =>
                  result.taskId === task.taskId
                    ? {
                        ...result,
                        status: "done" as const,
                        imageUrl: task.resultImageUrl ?? result.imageUrl ?? null,
                        historyId: task.historyId ?? null,
                      }
                    : result,
                ),
              );
              if (task.resultImageUrl) {
                setGeneratedUrl(task.resultImageUrl);
                setCurrentHistoryId(task.historyId ?? null);
                setGeneratedUrlSource("result");
                const prompt = matchedTask?.prompt ?? matchedTask?.title ?? "";
                const modelName = matchedTask?.modelName ?? "";
                setCurrentPrompt(prompt);
                setCurrentModel(modelName);
                setCurrentReuseSource({
                  prompt,
                  modelKey: matchedTask?.modelKey,
                  inputParams: matchedTask?.inputParams,
                });
                setProgress(null);
                rememberLatestResult(task.resultImageUrl, prompt, modelName);
              }
              void refreshProfile();
              return;
            }
            if (task.status === "failed" || task.status === "succeeded") {
              setGeneratedResults((results) =>
                results.map((result) =>
                  result.taskId === task.taskId ? { ...result, status: "failed" as const } : result,
                ),
              );
              setProgress(null);
              setAdminTasks((tasks) =>
                tasks.map((item) =>
                  item.id === task.taskId
                    ? {
                        ...item,
                        status: "failed" as const,
                        errorMessage: task.errorMessage ?? "任务生成失败",
                      }
                    : item,
                ),
              );
              setProgress(null);
            }
          })
          .catch((error) => {
            console.warn("[generation-tasks] poll failed", error);
          })
          .finally(() => {
            pollingTaskIdsRef.current.delete(taskId);
          });
      }
    }, 4000);

    return () => {
      cancelled = true;
      window.clearInterval(timer);
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [session?.user?.id, adminTasks]);

  const handleGenerateStart = (info: {
    prompt: string;
    modelName: string;
    modelKey?: string;
    inputParams?: Record<string, unknown>;
    batchTotal?: number;
  }) => {
    if (session && !adminBatchHasContext) {
      setAdminTasks([]);
    }
    setAdminPrimaryTaskInBatch(!!session);
    setGenerating(true);
    setGeneratedResults(
      info.batchTotal && info.batchTotal > 1
        ? Array.from({ length: info.batchTotal }, (_, index) => ({
            index,
            status: "pending" as const,
          }))
        : [],
    );
    setAdminPreparingNextTask(false);
    prepareCanvasForNewTask();
    setCurrentPrompt(info.prompt);
    setCurrentModel(info.modelName);
    setCurrentReuseSource({
      prompt: info.prompt,
      modelKey: info.modelKey,
      inputParams: info.inputParams,
    });
  };
  const handleGenerateDone = (
    url: string | null,
    historyId?: string | null,
    batch?: { index: number; total: number },
  ) => {
    if (batch && batch.total > 1) {
      setGeneratedResults((results) =>
        results.map((result) =>
          result.index === batch.index
            ? {
                ...result,
                status: url ? "done" : "failed",
                imageUrl: url,
                historyId: historyId ?? null,
              }
            : result,
        ),
      );
      if (url) {
        setGeneratedUrl(url);
        setCurrentHistoryId(historyId ?? null);
        setGeneratedUrlSource("result");
        rememberLatestResult(url, currentPrompt, currentModel);
      }
      if (batch.index < batch.total - 1) {
        setGenerating(true);
        return;
      }
      setGenerating(false);
      setAdminPreparingNextTask(false);
      setProgress(null);
      return;
    }

    setGenerating(false);
    setAdminPreparingNextTask(false);
    setAdminTasks((tasks) =>
      trimPanelTasks(
        url
          ? tasks.map((task) =>
              task.id.startsWith("admin-preview-") && task.status === "generating"
                ? { ...task, status: "done" as const, resultImageUrl: url }
                : task,
            )
          : tasks.map((task) =>
              task.id.startsWith("admin-preview-") && task.status === "generating"
                ? { ...task, status: "failed" as const }
                : task,
            ),
      ),
    );
    setProgress(null);
    if (url) {
      setGeneratedUrl(url);
      setCurrentHistoryId(historyId ?? null);
      setGeneratedUrlSource("result");
      rememberLatestResult(url, currentPrompt, currentModel);
    }
  };

  const handleAdminPrepareNextTask = () => {
    if (!canPrepareNextAdminTask) return;
    prepareCanvasForNewTask(activeQueueTask ?? undefined, { clearCurrentResult: false });
    setAdminPreparingNextTask(true);
  };

  const handleAdminCreateQueuedTask = async (input: {
    prompt: string;
    modelKey: string;
    modelName: string;
    inputParams: Record<string, unknown>;
    count?: number;
  }) => {
    if (!session) return false;
    const requestedCount = Math.max(1, Math.min(4, Math.floor(input.count ?? 1)));
    const remainingSlots = 4 - effectiveCurrentBatchTaskCount;
    if (remainingSlots <= 0) {
      throw new Error("本轮任务已满 4 个，请开始新一轮后再提交。");
    }

    const count = Math.min(requestedCount, remainingSlots);
    const queuedTasks: FloatingTask[] = [];
    for (let index = 0; index < count; index += 1) {
      const task = await createTask({
        data: {
          modelKey: input.modelKey,
          prompt: input.prompt,
          inputParams: input.inputParams,
        },
      });
      const title = task.prompt.trim().slice(0, 20) || input.modelName || task.modelId;
      queuedTasks.push({
        id: task.taskId,
        title: count > 1 ? `${title} · ${index + 1}/${count}` : title,
        status: "waiting",
        prompt: input.prompt,
        modelKey: input.modelKey,
        modelName: input.modelName,
        inputParams: input.inputParams,
      });
    }

    setAdminTasks((tasks) =>
      trimPanelTasks([...(!adminBatchHasContext ? [] : tasks), ...queuedTasks]),
    );
    prepareCanvasForNewTask(queuedTasks[0], {
      clearCurrentResult: generatedUrlSource !== "result" || adminActiveTaskCount === 0,
    });
    setGeneratedResults(
      count > 1
        ? queuedTasks.map((task, index) => ({
            index,
            taskId: task.id,
            status: "pending" as const,
          }))
        : [],
    );
    setAdminPreparingNextTask(false);
    return true;
  };

  const handleAdminClearTestTasks = async () => {
    if (!session) return;
    try {
      await cancelQueuedTasks({});
      setAdminTasks((tasks) =>
        tasks.filter(
          (task) =>
            task.status !== "waiting" &&
            task.status !== "submitting" &&
            task.status !== "generating",
        ),
      );
      setAdminPreparingNextTask(false);
      toast.success("未完成任务已清除");
    } catch (error) {
      const message = error instanceof Error ? error.message : "清除未完成任务失败";
      setProgress(null);
      toast.error(message);
    }
  };

  const handleAdminCancelTask = async (taskId: string) => {
    if (!session) return;
    if (cancelingTaskIds.includes(taskId)) return;
    setCancelingTaskIds((ids) => (ids.includes(taskId) ? ids : [...ids, taskId]));
    try {
      const task = (await cancelTask({ data: { taskId } })) as { taskId: string; status: string };
      if (task.status === "canceled") {
        setAdminTasks((tasks) => tasks.filter((item) => item.id !== task.taskId));
        toast.success("任务已取消");
      }
    } catch (error) {
      const message = error instanceof Error ? error.message : "任务取消失败";
      toast.error(message);
    } finally {
      setCancelingTaskIds((ids) => ids.filter((id) => id !== taskId));
    }
  };

  const handleRetryFailedTask = async (taskId: string) => {
    if (!session) return;
    if (retryingTaskIds.includes(taskId)) return;
    if (adminActiveTaskCount >= 4) {
      toast.error("任务已满 4/4");
      return;
    }

    const failedTask = adminTasks.find((task) => task.id === taskId && task.status === "failed");
    if (!failedTask?.prompt || !failedTask.modelKey) {
      toast.error("失败任务参数不完整，请编辑后重试。");
      return;
    }

    setRetryingTaskIds((ids) => (ids.includes(taskId) ? ids : [...ids, taskId]));
    try {
      const task = await createTask({
        data: {
          modelKey: failedTask.modelKey,
          prompt: failedTask.prompt,
          inputParams: failedTask.inputParams ?? {},
        },
      });
      const title = task.prompt.trim().slice(0, 20) || failedTask.modelName || task.modelId;
      const queuedTask: FloatingTask = {
        id: task.taskId,
        title,
        status: "waiting",
        prompt: task.prompt,
        modelKey: failedTask.modelKey,
        modelName: failedTask.modelName ?? task.modelId,
        inputParams: failedTask.inputParams ?? {},
      };
      setAdminTasks((tasks) => trimPanelTasks([...tasks, queuedTask]));
      prepareCanvasForNewTask(queuedTask, {
        clearCurrentResult: generatedUrlSource !== "result" || adminActiveTaskCount === 0,
      });
      toast.success("已重新加入任务队列");
    } catch (error) {
      const message = error instanceof Error ? error.message : "任务创建失败，请稍后重试。";
      toast.error(message);
    } finally {
      setRetryingTaskIds((ids) => ids.filter((id) => id !== taskId));
    }
  };

  const handleEditFailedTask = (taskId: string) => {
    const failedTask = adminTasks.find((task) => task.id === taskId && task.status === "failed");
    if (!failedTask?.prompt) {
      toast.error("失败任务参数不完整，无法回填。");
      return;
    }
    setAdminPreparingNextTask(false);
    setRetryPrefill({
      nonce: Date.now(),
      prompt: failedTask.prompt,
      modelKey: failedTask.modelKey,
      inputParams: failedTask.inputParams ?? {},
    });
  };

  const handleAdminStartTask = async (taskId: string) => {
    if (!session) return;
    if (startingTaskIds.includes(taskId)) return;
    const taskForCanvas = adminTasks.find((item) => item.id === taskId);
    setStartingTaskIds((ids) => (ids.includes(taskId) ? ids : [...ids, taskId]));
    setAdminTasks((tasks) =>
      tasks.map((item) =>
        item.id === taskId && item.status === "waiting"
          ? { ...item, status: "submitting" as const }
          : item,
      ),
    );
    if (taskForCanvas) {
      const submittingTask: FloatingTask = { ...taskForCanvas, status: "submitting" };
      prepareCanvasForNewTask(submittingTask, { clearCurrentResult: false });
    }
    try {
      const task = (await startTask({ data: { taskId } })) as {
        taskId: string;
        status: string;
        resultImageUrl?: string | null;
        errorMessage?: string | null;
        deductionStatus?: string | null;
        historyId?: string | null;
      };
      const matchedTask = adminTasks.find((item) => item.id === task.taskId);
      const finalized =
        task.status === "succeeded" && task.deductionStatus === "charged" && !!task.historyId;
      const nextStatus = finalized
        ? "done"
        : task.status === "failed" || task.status === "succeeded"
          ? "failed"
          : "generating";
      setAdminTasks((tasks) =>
        trimPanelTasks(
          finalized
            ? tasks.map((item) =>
                item.id === task.taskId
                  ? {
                      ...item,
                      status: "done" as const,
                      resultImageUrl: task.resultImageUrl ?? item.resultImageUrl ?? null,
                    }
                  : item,
              )
            : tasks.map((item) =>
                item.id === task.taskId
                  ? {
                      ...item,
                      status: nextStatus as FloatingTask["status"],
                      resultImageUrl: task.resultImageUrl ?? item.resultImageUrl ?? null,
                      errorMessage:
                        nextStatus === "failed"
                          ? (task.errorMessage ?? "任务生成失败")
                          : item.errorMessage,
                    }
                  : item,
              ),
        ),
      );
      if (finalized) {
        setGeneratedResults((results) =>
          results.map((result) =>
            result.taskId === task.taskId
              ? {
                  ...result,
                  status: "done" as const,
                  imageUrl: task.resultImageUrl ?? result.imageUrl ?? null,
                  historyId: task.historyId ?? null,
                }
              : result,
          ),
        );
        if (task.resultImageUrl) {
          setGeneratedUrl(task.resultImageUrl);
          setCurrentHistoryId(task.historyId ?? null);
          setGeneratedUrlSource("result");
          const prompt = matchedTask?.prompt ?? matchedTask?.title ?? "";
          const modelName = matchedTask?.modelName ?? "";
          setCurrentPrompt(prompt);
          setCurrentModel(modelName);
          setCurrentReuseSource({
            prompt,
            modelKey: matchedTask?.modelKey,
            inputParams: matchedTask?.inputParams,
          });
          setProgress(null);
          rememberLatestResult(task.resultImageUrl, prompt, modelName);
        }
        await refreshProfile();
        toast.success("任务已完成");
      } else if (task.status === "failed" || task.status === "succeeded") {
        setGeneratedResults((results) =>
          results.map((result) =>
            result.taskId === task.taskId ? { ...result, status: "failed" as const } : result,
          ),
        );
        setProgress(null);
        toast.error(task.errorMessage ?? "任务生成失败");
      } else {
        toast.success("任务已进入生成中");
      }
    } catch (error) {
      const message = error instanceof Error ? error.message : "任务启动失败";
      setAdminTasks((tasks) =>
        tasks.map((item) =>
          item.id === taskId ? { ...item, status: "failed" as const, errorMessage: message } : item,
        ),
      );
      setGeneratedResults((results) =>
        results.map((result) =>
          result.taskId === taskId ? { ...result, status: "failed" as const } : result,
        ),
      );
      setProgress(null);
      toast.error(message);
    } finally {
      setStartingTaskIds((ids) => ids.filter((id) => id !== taskId));
    }
  };

  useEffect(() => {
    if (!session) return;
    if (generating) return;
    const runningOrStartingIds = new Set(startingTaskIds);
    for (const task of adminTasks) {
      if (task.status === "submitting" || task.status === "generating") {
        runningOrStartingIds.add(task.id);
      }
    }
    if (runningOrStartingIds.size > 0) return;

    const taskToStart = adminTasks.find(
      (task) => task.status === "waiting" && !startingTaskIds.includes(task.id),
    );
    if (!taskToStart) return;

    void handleAdminStartTask(taskToStart.id);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [session?.user?.id, adminTasks, startingTaskIds, generating]);

  const handleReuseCurrentResult = () => {
    const source = currentReuseSource ?? (currentPrompt ? { prompt: currentPrompt } : null);
    if (!source?.prompt) {
      toast.error("没有可复用的提示词");
      return;
    }

    const referenceImages = getReusableReferenceImages(source.inputParams);
    setReusePrefill({
      nonce: Date.now(),
      prompt: source.prompt,
      modelKey: source.modelKey,
      inputParams: {
        ...(source.inputParams ?? {}),
        referenceImages,
      },
    });
    if (referenceImages.length > 0) {
      toast.success("已复用提示词和参考图，可修改后再次生成");
    } else {
      toast.message("已复用提示词，未找到可复用参考图");
    }
  };

  const showAuth = !loading && (!session || forceAuth);
  const credits = profile?.credits ?? 0;

  return (
    <div className="min-h-[100dvh] w-screen overflow-y-auto bg-background text-foreground lg:flex lg:h-screen lg:flex-col lg:overflow-hidden">
      <div
        className={`${showAuth ? "pointer-events-none select-none blur-sm" : ""} min-h-[100dvh] lg:flex lg:min-h-0 lg:flex-1 lg:flex-col`}
      >
        <TopBar
          credits={credits}
          onOpenHistory={() => setHistoryOpen(true)}
          onOpenAnnouncements={() => setAnnouncementsOpen(true)}
          onSwitchAccount={() => setForceAuth(true)}
        />
        <div className="grid grid-cols-1 pb-[calc(env(safe-area-inset-bottom)+10rem)] lg:min-h-0 lg:flex-1 lg:grid-cols-2 lg:overflow-hidden lg:pb-0">
          <ControlPanel
            onGenerateStart={handleGenerateStart}
            onGenerateDone={handleGenerateDone}
            generatedImageUrl={generatedUrl}
            generatedHistoryId={currentHistoryId}
            generatedImageDragToken={generatedImageDragToken}
            onProgress={setProgress}
            generating={generating}
            retryPrefill={retryPrefill}
            reusePrefill={reusePrefill}
            referenceResetToken={referenceResetToken}
            isAdmin={!!session}
            adminPreparingNextTask={adminPreparingNextTask}
            adminCurrentBatchTaskCount={effectiveCurrentBatchTaskCount}
            canPrepareNextAdminTask={canPrepareNextAdminTask}
            onAdminPrepareNextTask={handleAdminPrepareNextTask}
            onAdminCreateQueuedTask={handleAdminCreateQueuedTask}
          />
          <Canvas
            userId={session?.user?.id ?? null}
            generating={generating || shouldShowQueueLoadingOnCanvas}
            heroIndex={0}
            generatedUrl={generatedUrl}
            generatedResults={generatedResults}
            generatedUrlSource={generatedUrlSource}
            generatedImageDragToken={generatedImageDragToken}
            currentHistoryId={currentHistoryId}
            currentPrompt={currentPrompt}
            currentModel={currentModel}
            progress={shouldShowQueueLoadingOnCanvas ? queueProgress : progress}
            historyOpen={historyOpen}
            onHistoryOpenChange={setHistoryOpen}
            onReuseCurrent={handleReuseCurrentResult}
            onSelectHistory={(url, historyId, prompt, model, reuseSource) => {
              setGeneratedUrl(url);
              setGeneratedResults([]);
              setCurrentHistoryId(historyId);
              setGeneratedUrlSource("history");
              setCurrentPrompt(prompt);
              setCurrentModel(model);
              setCurrentReuseSource({
                prompt,
                modelKey: reuseSource?.modelKey ?? undefined,
                inputParams: reuseSource?.inputParams ?? undefined,
              });
              setReferenceResetToken((token) => token + 1);
            }}
          />
        </div>
        {session && (
          <TaskFloatingPanel
            tasks={adminTasks}
            maxTasks={4}
            onClearTestTasks={handleAdminClearTestTasks}
            startingTaskIds={startingTaskIds}
            onCancelTask={handleAdminCancelTask}
            cancelingTaskIds={cancelingTaskIds}
            onRetryTask={handleRetryFailedTask}
            retryingTaskIds={retryingTaskIds}
            onEditTask={handleEditFailedTask}
            currentTaskCount={effectiveCurrentBatchTaskCount}
          />
        )}
      </div>
      {!showAuth && (
        <Suspense fallback={null}>
          <AnnouncementCenter
            open={announcementsOpen}
            onOpenChange={setAnnouncementsOpen}
            autoOpenLatest
          />
        </Suspense>
      )}
      {showAuth && (
        <Suspense fallback={null}>
          <AuthModal onSuccess={() => setForceAuth(false)} />
        </Suspense>
      )}
    </div>
  );
}
