import { errorMessage } from "@/lib/error-message";
import { useCallback, useEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";
import {
  Download,
  Copy,
  Maximize2,
  Sparkles,
  ArrowUpRight,
  X,
  Clock,
  ImageIcon,
  ListOrdered,
  Loader2,
  CheckCircle2,
  RotateCcw,
  XCircle,
} from "lucide-react";
import { Sheet, SheetContent } from "@/components/ui/sheet";
import { toast } from "sonner";
import { useServerFn } from "@tanstack/react-start";
import { getMyGenerationHistory } from "@/lib/admin.functions";
import { getCachedHistoryFirstPage, setCachedHistoryFirstPage } from "@/lib/history-metadata-cache";
import { getCachedPreview, loadHistoryPreview, type PreviewSize } from "@/lib/preview-cache";
import { advanceGenerationProgress } from "@/lib/generation-progress";
import type { GenProgress } from "./ControlPanel";

const PAGE_SIZE = 20;
const HISTORY_RESET_CACHE_MS = 60_000;

function HistoryThumbnail({
  imageUrl,
  userId,
  historyId,
  size = 480,
}: {
  imageUrl: string;
  userId?: string | null;
  historyId: string;
  size?: PreviewSize;
}) {
  const containerRef = useRef<HTMLDivElement | null>(null);
  const [previewUrl, setPreviewUrl] = useState<string | null>(
    userId ? getCachedPreview(userId, historyId, size) : null,
  );
  const [previewFailed, setPreviewFailed] = useState(false);
  const [visible, setVisible] = useState(!!(userId && getCachedPreview(userId, historyId, size)));

  useEffect(() => {
    const cached = userId ? getCachedPreview(userId, historyId, size) : null;
    setPreviewUrl(cached);
    setPreviewFailed(false);
    setVisible(!!cached);
    if (!userId || cached) return;

    if (typeof IntersectionObserver === "undefined") {
      setVisible(true);
      return;
    }

    const observer = new IntersectionObserver(
      ([entry]) => {
        if (entry?.isIntersecting) {
          setVisible(true);
          observer.disconnect();
        }
      },
      { rootMargin: "300px" },
    );
    if (containerRef.current) observer.observe(containerRef.current);
    return () => observer.disconnect();
  }, [userId, historyId, imageUrl, size]);

  useEffect(() => {
    if (!visible || previewUrl || !userId) return;
    let cancelled = false;
    void loadHistoryPreview(userId, historyId, size)
      .then((url) => {
        if (!cancelled) setPreviewUrl(url);
      })
      .catch(() => {
        if (!cancelled) setPreviewFailed(true);
      });
    return () => {
      cancelled = true;
    };
  }, [visible, previewUrl, userId, historyId, size]);

  if (!previewUrl && !imageUrl) {
    return (
      <div
        ref={containerRef}
        className="flex h-full w-full items-center justify-center bg-black/30 text-[10px] text-white/65"
      >
        {previewFailed || !userId ? (
          "预览暂时不可用"
        ) : visible ? (
          <Loader2 className="h-4 w-4 animate-spin text-primary" />
        ) : null}
      </div>
    );
  }

  return (
    <div ref={containerRef} className="h-full w-full">
      <img
        src={previewUrl ?? imageUrl}
        alt=""
        width={size}
        height={size}
        loading="lazy"
        decoding="async"
        className="h-full w-full object-cover transition-transform duration-500 group-hover:scale-110"
      />
    </div>
  );
}

import type { HistoryItem } from "@/lib/history-metadata-cache";

function normalizeHistoryImageKey(item: HistoryItem) {
  const raw = item.originalImageUrl || item.image_url || item.thumbnailUrl || "";
  if (!raw) return item.id;
  try {
    const url = new URL(raw);
    url.search = "";
    url.hash = "";
    return url.toString();
  } catch {
    return raw.split(/[?#]/, 1)[0] || item.id;
  }
}

function BatchResultCanvas({
  results,
  onCheckTask,
}: {
  results: GeneratedImageResult[];
  onCheckTask?: (taskId: string) => void;
}) {
  const completed = results.filter((result) => result.status === "done").length;
  return (
    <div className="flex h-full w-full flex-col gap-3 bg-card/80 p-4">
      <div className="flex items-center justify-between rounded-xl border border-border/60 bg-black/20 px-4 py-3">
        <div>
          <div className="text-sm font-semibold text-foreground">批量生成结果</div>
          <div className="mt-0.5 text-[11px] text-muted-foreground">
            同一提示词 · 完成一张显示一张
          </div>
        </div>
        <span className="rounded-full border border-primary/30 bg-primary/10 px-2.5 py-1 font-mono text-xs text-primary">
          {completed}/{results.length}
        </span>
      </div>
      <div className="grid min-h-0 flex-1 grid-cols-2 grid-rows-2 gap-3">
        {results.map((result) => (
          <div
            key={result.index}
            className="group relative min-h-0 overflow-hidden rounded-xl border border-border/70 bg-black/30"
          >
            {result.status === "done" ? (
              result.imageUrl ? (
                <>
                  <img
                    src={result.imageUrl}
                    alt={`第 ${result.index + 1} 张生成结果`}
                    className="h-full w-full object-contain"
                  />
                  <button
                    type="button"
                    onClick={() =>
                      downloadImage(result.imageUrl!, `shuntu-batch-${result.index + 1}.png`)
                    }
                    className="absolute bottom-2 right-2 rounded-lg bg-black/70 px-2.5 py-1.5 text-[10px] text-white opacity-0 transition-opacity group-hover:opacity-100"
                  >
                    下载原图
                  </button>
                </>
              ) : (
                <div className="flex h-full flex-col items-center justify-center gap-2 text-xs text-muted-foreground">
                  <CheckCircle2 className="h-5 w-5 text-primary" />第 {result.index + 1}{" "}
                  张已完成，结果链接暂不可用
                </div>
              )
            ) : result.status === "unconfirmed" ? (
              <div className="flex h-full flex-col items-center justify-center gap-2 px-4 text-center text-xs text-amber-200">
                <Clock className="h-5 w-5" />第 {result.index + 1} 张结果待确认
                <span>暂勿重复生成</span>
                {result.taskId && onCheckTask && (
                  <button type="button" onClick={() => onCheckTask(result.taskId!)}>
                    查询结果
                  </button>
                )}
              </div>
            ) : result.status === "failed" ? (
              <div className="flex h-full flex-col items-center justify-center gap-2 text-xs text-destructive/90">
                <XCircle className="h-5 w-5" />第 {result.index + 1} 张生成失败
              </div>
            ) : (
              <div className="flex h-full flex-col items-center justify-center gap-2 text-xs text-muted-foreground">
                <Loader2 className="h-6 w-6 animate-spin text-primary" />第 {result.index + 1}{" "}
                张生成中…
              </div>
            )}
          </div>
        ))}
      </div>
    </div>
  );
}

function timeAgo(iso: string) {
  const t = new Date(iso).getTime();
  const diff = Math.max(0, Date.now() - t);
  const m = Math.floor(diff / 60000);
  if (m < 1) return "刚刚";
  if (m < 60) return `${m} 分钟前`;
  const h = Math.floor(m / 60);
  if (h < 24) return `${h} 小时前`;
  const d = Math.floor(h / 24);
  return `${d} 天前`;
}

type Props = {
  userId?: string | null;
  generating: boolean;
  heroIndex?: number;
  generatedUrl?: string | null;
  generatedResults?: GeneratedImageResult[];
  generationIssue?: { taskId: string; message: string; checking: boolean; canceled?: boolean };
  onCheckTask?: (taskId: string) => void;
  generatedImageDragToken?: string | null;
  currentHistoryId?: string | null;
  generatedUrlSource?: "result" | "history" | null;
  currentPrompt?: string;
  currentModel?: string;
  progress?: GenProgress | null;
  historyOpen: boolean;
  onHistoryOpenChange: (v: boolean) => void;
  onReuseCurrent: () => void;
  onSelectHistory: (
    url: string,
    historyId: string,
    prompt: string,
    model: string,
    reuseSource?: { modelKey?: string | null; inputParams?: Record<string, unknown> | null },
  ) => void;
};

export type GeneratedImageResult = {
  index: number;
  taskId?: string;
  status: "pending" | "done" | "failed" | "unconfirmed";
  imageUrl?: string | null;
  historyId?: string | null;
};

function safeDecodeFilename(value: string) {
  try {
    return decodeURIComponent(value);
  } catch {
    return value;
  }
}

function getDownloadFilename(url: string, fallback = "shuntu-generated-image.png") {
  try {
    const parsed = new URL(url, window.location.href);
    const lastSegment = parsed.pathname.split("/").filter(Boolean).pop();
    if (lastSegment) return safeDecodeFilename(lastSegment);
  } catch {
    const lastSegment = url.split("?")[0]?.split("#")[0]?.split("/").filter(Boolean).pop();
    if (lastSegment) return safeDecodeFilename(lastSegment);
  }
  return fallback;
}

async function downloadImage(url: string, fallbackFilename = "shuntu-generated-image.png") {
  const filename = getDownloadFilename(url, fallbackFilename);
  try {
    const proxyUrl = `/api/download-image?url=${encodeURIComponent(url)}`;
    const res = await fetch(proxyUrl);
    if (!res.ok) throw new Error(String(res.status));
    const blob = await res.blob();
    const objectUrl = URL.createObjectURL(blob);
    const a = document.createElement("a");
    a.href = objectUrl;
    a.download = filename;
    document.body.appendChild(a);
    a.click();
    a.remove();
    setTimeout(() => URL.revokeObjectURL(objectUrl), 1000);
    toast.success("已开始下载");
  } catch {
    toast.error("下载失败，请稍后重试");
  }
}

async function copyToClipboard(text: string) {
  if (!text) return toast.error("没有可复制的提示词");
  try {
    await navigator.clipboard.writeText(text);
    toast.success("提示词已复制");
  } catch {
    toast.error("复制失败，请手动选择文本");
  }
}

export function Canvas({
  userId,
  generating,
  generatedUrl,
  generatedResults = [],
  generationIssue,
  onCheckTask,
  generatedImageDragToken,
  currentHistoryId,
  generatedUrlSource,
  currentPrompt,
  currentModel,
  progress,
  historyOpen,
  onHistoryOpenChange,
  onReuseCurrent,
  onSelectHistory,
}: Props) {
  const [lightbox, setLightbox] = useState<HistoryItem | null>(null);
  const [heroLightbox, setHeroLightbox] = useState(false);
  const [history, setHistory] = useState<HistoryItem[]>([]);
  const [total, setTotal] = useState(0);
  const [maxKeep, setMaxKeep] = useState(100);
  const [maxDays, setMaxDays] = useState(15);
  const [isAdmin, setIsAdmin] = useState(false);
  const [loadingHistory, setLoadingHistory] = useState(false);
  const [loadingMore, setLoadingMore] = useState(false);
  const [historyError, setHistoryError] = useState<string | null>(null);
  const [hasMore, setHasMore] = useState(true);
  const [resultImageOutcome, setResultImageOutcome] = useState<{
    url: string;
    status: "ready" | "failed";
  } | null>(null);
  const [revealedResultUrl, setRevealedResultUrl] = useState<string | null>(null);
  const fetchHistory = useServerFn(getMyGenerationHistory);
  const scrollContainerRef = useRef<HTMLDivElement | null>(null);
  const historySentinelRef = useRef<HTMLDivElement | null>(null);
  const inFlightRef = useRef(false);
  const historyRef = useRef<HistoryItem[]>([]);
  const totalRef = useRef(0);
  const rawLoadedCountRef = useRef(0);
  const hasMoreRef = useRef(true);
  const userIdRef = useRef<string | null | undefined>(userId);
  const lastHistoryResetAtRef = useRef(0);
  useEffect(() => {
    historyRef.current = history;
  }, [history]);
  useEffect(() => {
    totalRef.current = total;
  }, [total]);
  useEffect(() => {
    hasMoreRef.current = hasMore;
  }, [hasMore]);
  useEffect(() => {
    userIdRef.current = userId;
  }, [userId]);

  useEffect(() => {
    inFlightRef.current = false;
    historyRef.current = [];
    totalRef.current = 0;
    rawLoadedCountRef.current = 0;
    hasMoreRef.current = true;
    lastHistoryResetAtRef.current = 0;
    setHistory([]);
    setTotal(0);
    setMaxKeep(100);
    setMaxDays(15);
    setIsAdmin(false);
    setHistoryError(null);
    setHasMore(true);
    setLoadingHistory(false);
    setLoadingMore(false);
    setLightbox(null);
    setHeroLightbox(false);
    setResultImageOutcome(null);
    setRevealedResultUrl(null);
  }, [userId]);

  useEffect(() => {
    if (!userId) return;
    let cancelled = false;
    void (async () => {
      try {
        const cached = getCachedHistoryFirstPage(userId) as {
          items: HistoryItem[];
          total?: number;
          limit: number;
          offset: number;
          maxKeep?: number;
          maxDays?: number;
          isAdmin?: boolean;
        } | null;
        const firstPage =
          cached ??
          ((await fetchHistory({ data: { limit: PAGE_SIZE, offset: 0 } })) as {
            items: HistoryItem[];
            total?: number;
            limit: number;
            offset: number;
            maxKeep?: number;
            maxDays?: number;
            isAdmin?: boolean;
          });
        if (cancelled) return;
        setCachedHistoryFirstPage(userId, firstPage);
      } catch {
        // History loading remains the fallback when the cache warm-up is unavailable.
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [fetchHistory, userId]);

  const loadHistory = useCallback(
    async (mode: "reset" | "append" = "reset") => {
      const requestUserId = userIdRef.current;
      if (!requestUserId) return;
      if (inFlightRef.current) return;
      if (mode === "append") {
        if (!hasMoreRef.current) return;
        if (totalRef.current > 0 && rawLoadedCountRef.current >= totalRef.current) return;
      }
      inFlightRef.current = true;
      if (mode === "reset") {
        setLoadingHistory(true);
        setHistoryError(null);
        setHasMore(true);
        hasMoreRef.current = true;
        rawLoadedCountRef.current = 0;
      } else {
        setLoadingMore(true);
      }
      try {
        const offset = mode === "append" ? rawLoadedCountRef.current : 0;
        const cached = mode === "reset" ? getCachedHistoryFirstPage(requestUserId) : null;
        const res =
          cached ??
          ((await fetchHistory({ data: { limit: PAGE_SIZE, offset } })) as {
            items: HistoryItem[];
            total?: number;
            limit: number;
            offset: number;
            maxKeep?: number;
            maxDays?: number;
            isAdmin?: boolean;
          });
        if (userIdRef.current !== requestUserId) return;
        const items = res.items ?? [];
        const returnedTotal = Number(res.total ?? 0);
        const nextRawLoadedCount = offset + items.length;
        const nextHasMore =
          returnedTotal > 0 ? nextRawLoadedCount < returnedTotal : items.length >= PAGE_SIZE;
        rawLoadedCountRef.current = nextRawLoadedCount;
        setTotal(returnedTotal);
        setHasMore(nextHasMore);
        hasMoreRef.current = nextHasMore;
        if (res.maxKeep) setMaxKeep(res.maxKeep);
        if (res.maxDays) setMaxDays(res.maxDays);
        if (typeof res.isAdmin === "boolean") setIsAdmin(res.isAdmin);
        if (mode === "reset") setCachedHistoryFirstPage(requestUserId, res);
        setHistory((prev) => {
          const base = mode === "append" ? prev : [];
          // 双保险：按图片 URL 去重，杜绝同一张图片重复展示
          const seen = new Set(base.map(normalizeHistoryImageKey));
          const merged = [...base];
          for (const it of items) {
            const key = normalizeHistoryImageKey(it);
            if (seen.has(key)) continue;
            seen.add(key);
            merged.push(it);
          }
          return merged;
        });
        if (mode === "reset") lastHistoryResetAtRef.current = Date.now();
      } catch (e: unknown) {
        console.warn("[history] load failed", e);
        if (mode === "reset") setHistoryError(errorMessage(e) ?? "加载失败，请稍后再试");
      } finally {
        setLoadingHistory(false);
        setLoadingMore(false);
        inFlightRef.current = false;
      }
    },
    [fetchHistory],
  );

  useEffect(() => {
    if (!historyOpen) return;
    if (Date.now() - lastHistoryResetAtRef.current <= HISTORY_RESET_CACHE_MS) return;
    loadHistory("reset");
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [historyOpen, userId]);

  useEffect(() => {
    if (!historyOpen || !hasMore || loadingHistory || loadingMore) return;
    const root = scrollContainerRef.current;
    const sentinel = historySentinelRef.current;
    if (!root || !sentinel || typeof IntersectionObserver === "undefined") return;
    const observer = new IntersectionObserver(
      ([entry]) => {
        if (entry?.isIntersecting) loadHistory("append");
      },
      { root, rootMargin: "500px 0px", threshold: 0 },
    );
    observer.observe(sentinel);
    return () => observer.disconnect();
  }, [hasMore, historyOpen, loadHistory, loadingHistory, loadingMore, history.length]);

  // 当主画布出现新图（生成完成）时，自动刷新历史，确保下次打开抽屉是最新的
  useEffect(() => {
    if (generatedUrl) loadHistory("reset");
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [generatedUrl]);

  // 无限滚动：接近滚动容器底部时加载下一页
  const handleHistoryScroll = useCallback(
    (e: React.UIEvent<HTMLDivElement>) => {
      if (loadingHistory || loadingMore || historyError) return;
      if (!hasMore) return;
      if (totalRef.current > 0 && rawLoadedCountRef.current >= totalRef.current) return;
      const el = e.currentTarget;
      if (el.scrollTop + el.clientHeight >= el.scrollHeight - 300) {
        loadHistory("append");
      }
    },
    [loadingHistory, loadingMore, historyError, hasMore, loadHistory],
  );

  const heroPrompt = currentPrompt ?? "";
  const heroModel = currentModel ?? "当前模型";
  const isLightboxOpen = !!lightbox || heroLightbox;
  const resultIsReady =
    !!generatedUrl &&
    resultImageOutcome?.url === generatedUrl &&
    resultImageOutcome.status === "ready";
  const resultHasFailed =
    !!generatedUrl &&
    resultImageOutcome?.url === generatedUrl &&
    resultImageOutcome.status === "failed";
  const awaitingResultImage =
    !!generatedUrl &&
    generatedUrlSource === "result" &&
    !resultHasFailed &&
    revealedResultUrl !== generatedUrl;
  const finishResultHandoff = useCallback(() => {
    setRevealedResultUrl(generatedUrl ?? null);
  }, [generatedUrl]);

  return (
    <main className="flex min-h-[70dvh] flex-col overflow-visible bg-background p-3 lg:h-full lg:min-h-0 lg:overflow-hidden">
      {/* Main canvas — pure, full height */}
      <div className="group relative min-h-[62dvh] overflow-hidden rounded-2xl border border-border bg-card lg:flex-1 lg:min-h-0">
        {generatedResults.length > 1 ? (
          <BatchResultCanvas results={generatedResults} onCheckTask={onCheckTask} />
        ) : generatedUrl && !generating ? (
          <>
            <div
              draggable={!!generatedImageDragToken}
              onDragStart={(event) => {
                if (!generatedImageDragToken) {
                  event.preventDefault();
                  return;
                }
                event.dataTransfer.effectAllowed = "copy";
                event.dataTransfer.setData(
                  "application/x-shuntu-generated-image",
                  generatedImageDragToken,
                );
              }}
              className="absolute inset-0"
            >
              <GeneratedPreviewImage
                key={generatedUrl}
                fallbackSrc={generatedUrl}
                previewSize={1536}
                alt="生成结果"
                className="absolute inset-0"
                showLoadingOverlay={generatedUrlSource !== "result"}
                onReady={() => setResultImageOutcome({ url: generatedUrl, status: "ready" })}
                onFailed={() => setResultImageOutcome({ url: generatedUrl, status: "failed" })}
              />
            </div>
            <div className="pointer-events-none absolute inset-0 bg-gradient-to-t from-black/70 via-transparent to-black/30 opacity-0 transition-opacity group-hover:opacity-100" />
            <div className="absolute left-3 top-3 z-20 flex items-center gap-1.5 opacity-70 transition-opacity group-hover:opacity-100">
              <HeroAction label="查看大图" onClick={() => setHeroLightbox(true)}>
                <Maximize2 className="h-3.5 w-3.5" />
              </HeroAction>
              <HeroAction label="复制提示词" onClick={() => copyToClipboard(heroPrompt)}>
                <Copy className="h-3.5 w-3.5" />
              </HeroAction>
              <HeroAction label="一键复用" onClick={onReuseCurrent}>
                <RotateCcw className="h-3.5 w-3.5" />
              </HeroAction>
              <HeroAction
                label="下载"
                onClick={() => downloadImage(generatedUrl, `shuntu-${Date.now()}.png`)}
              >
                <Download className="h-3.5 w-3.5" />
              </HeroAction>
            </div>
            {heroPrompt && (
              <div className="absolute inset-x-3 bottom-3 opacity-0 transition-opacity group-hover:opacity-100">
                <div className="glass max-w-2xl rounded-xl px-3 py-2">
                  <p className="line-clamp-2 text-[11px] leading-snug text-foreground/90">
                    {heroPrompt}
                  </p>
                </div>
              </div>
            )}
          </>
        ) : generationIssue ? (
          <div className="flex h-full min-h-[62dvh] flex-col items-center justify-center gap-4 px-8 text-center">
            <Clock className="h-9 w-9 text-amber-300" />
            <h2 className="text-lg font-semibold">
              {generationIssue.canceled ? "任务超时已取消" : "生成结果待确认"}
            </h2>
            <p className="max-w-md text-sm leading-relaxed text-muted-foreground">
              {generationIssue.message}
            </p>
            <div className="flex gap-3">
              {!generationIssue.canceled && (
                <button
                  type="button"
                  disabled={generationIssue.checking}
                  onClick={() => onCheckTask?.(generationIssue.taskId)}
                  className="rounded-lg bg-primary px-4 py-2 text-sm text-primary-foreground disabled:opacity-60"
                >
                  {generationIssue.checking ? "查询中…" : "查询结果"}
                </button>
              )}
              <button
                type="button"
                onClick={() => onHistoryOpenChange(true)}
                className="rounded-lg border border-border px-4 py-2 text-sm"
              >
                查看历史记录
              </button>
            </div>
            <span className="font-mono text-xs text-muted-foreground">
              任务 {generationIssue.taskId.slice(0, 8)}
            </span>
          </div>
        ) : (
          <EmptyPlaceholder />
        )}
        {generatedResults.length <= 1 && (generating || awaitingResultImage) && (
          <div className="absolute inset-0 z-30">
            <QueueProgress
              progress={progress ?? null}
              imageLoading={!generating && awaitingResultImage && !resultIsReady}
              complete={!generating && resultIsReady}
              onComplete={finishResultHandoff}
            />
          </div>
        )}
      </div>

      {/* History drawer */}
      <Sheet open={historyOpen} onOpenChange={onHistoryOpenChange}>
        <SheetContent
          side="right"
          onPointerDownOutside={(event) => {
            if (isLightboxOpen) event.preventDefault();
          }}
          onInteractOutside={(event) => {
            if (isLightboxOpen) event.preventDefault();
          }}
          onEscapeKeyDown={(event) => {
            if (isLightboxOpen) event.preventDefault();
          }}
          className="w-[420px] border-l border-border bg-card/95 p-0 backdrop-blur-2xl sm:max-w-none"
        >
          <div className="border-b border-border/60 px-5 py-4">
            <div className="flex items-center gap-2">
              <Clock className="h-4 w-4 text-primary" />
              <h2 className="font-display text-base font-semibold tracking-tight">历史记录</h2>
            </div>
            <p className="mt-0.5 text-[11px] font-light text-muted-foreground">
              {isAdmin
                ? `管理员历史记录 · 全站最近 ${maxKeep} 张 · 重复图片已合并展示`
                : `最近历史记录 · 重复图片已合并展示 · 最多显示 ${maxKeep} 张`}
            </p>
          </div>
          <div
            ref={scrollContainerRef}
            data-history-scroll-container
            onScroll={handleHistoryScroll}
            className="scrollbar-thin h-[calc(100vh-72px)] overflow-y-auto p-4"
          >
            {loadingHistory ? (
              <div className="py-20 text-center text-xs text-muted-foreground">
                正在加载历史记录…
              </div>
            ) : historyError ? (
              <div className="py-20 text-center text-xs text-muted-foreground">
                <div className="mb-3">{historyError}</div>
                <button
                  onClick={() => loadHistory("reset")}
                  className="rounded-md border border-border px-3 py-1.5 text-[11px] hover:border-primary/60 hover:text-primary"
                >
                  重试
                </button>
              </div>
            ) : history.length === 0 ? (
              <div className="py-20 text-center text-xs text-muted-foreground">
                还没有历史作品，去生成第一张吧
              </div>
            ) : (
              <>
                <div className="grid grid-cols-2 gap-3">
                  {history.map((item) => {
                    return (
                      <div
                        key={item.id}
                        className="group relative aspect-square overflow-hidden rounded-xl border border-border bg-card transition-all hover:-translate-y-0.5 hover:border-primary/50 hover:shadow-glow"
                      >
                        <button
                          onClick={() => {
                            onSelectHistory(
                              item.originalImageUrl,
                              item.id,
                              item.prompt ?? "",
                              item.model,
                              {
                                modelKey: item.modelKey,
                                inputParams: item.inputParams,
                              },
                            );
                            onHistoryOpenChange(false);
                          }}
                          className="absolute inset-0"
                        >
                          <HistoryThumbnail
                            imageUrl={item.originalImageUrl}
                            userId={userId}
                            historyId={item.id}
                          />
                        </button>
                        <div className="pointer-events-none absolute inset-0 bg-gradient-to-t from-black/85 via-black/0 opacity-0 transition-opacity group-hover:opacity-100" />
                        {isAdmin && (
                          <div className="pointer-events-none absolute inset-x-0 top-0 bg-gradient-to-b from-black/70 to-transparent px-2 py-1">
                            <span
                              className="line-clamp-1 text-[9px] font-medium text-white/90"
                              title={item.authorEmail ?? item.userId ?? ""}
                            >
                              {item.authorEmail || item.userId?.slice(0, 8) || "-"}
                            </span>
                          </div>
                        )}
                        <div className="absolute left-2 top-2 opacity-0 transition-opacity group-hover:opacity-100">
                          <span className="glass rounded-full px-1.5 py-0.5 text-[8px] font-semibold uppercase text-primary">
                            {item.model.split(" ")[0]}
                          </span>
                        </div>
                        <div className="absolute inset-x-2 bottom-2 flex items-end justify-between gap-1 opacity-0 transition-opacity group-hover:opacity-100">
                          <span className="font-mono text-[9px] text-foreground/70">
                            {timeAgo(item.createdAt)}
                          </span>
                          <div className="flex items-center gap-1">
                            <button
                              onClick={(e) => {
                                e.stopPropagation();
                                copyToClipboard(item.prompt ?? "");
                              }}
                              title="复制提示词"
                              className="glass flex h-6 w-6 items-center justify-center rounded-md text-foreground/90 hover:bg-primary/20 hover:text-primary"
                            >
                              <Copy className="h-2.5 w-2.5" />
                            </button>
                            <button
                              onClick={(e) => {
                                e.stopPropagation();
                                downloadImage(
                                  item.originalImageUrl,
                                  `shuntu-${item.model}-${item.id}.png`,
                                );
                              }}
                              title="下载原图"
                              className="glass flex h-6 w-6 items-center justify-center rounded-md text-foreground/90 hover:bg-primary/20 hover:text-primary"
                            >
                              <Download className="h-2.5 w-2.5" />
                            </button>
                            <button
                              onClick={(e) => {
                                e.stopPropagation();
                                setLightbox(item);
                              }}
                              title="查看大图"
                              className="glass flex h-6 w-6 items-center justify-center rounded-md text-foreground/90 hover:bg-primary/20 hover:text-primary"
                            >
                              <Maximize2 className="h-2.5 w-2.5" />
                            </button>
                          </div>
                        </div>
                      </div>
                    );
                  })}
                </div>
                <div ref={historySentinelRef} aria-hidden="true" className="h-8" />
                {loadingMore && (
                  <div className="py-3 text-center text-[11px] text-muted-foreground">
                    正在加载更多…
                  </div>
                )}
                {!loadingMore && !hasMore && history.length > 0 && (
                  <div className="py-3 text-center text-[10px] text-muted-foreground/70">
                    没有更多历史记录了
                  </div>
                )}
              </>
            )}
          </div>
        </SheetContent>
      </Sheet>

      {lightbox && (
        <Lightbox
          downloadSrc={lightbox.originalImageUrl}
          fallbackSrc={lightbox.originalImageUrl}
          previewUrl={userId ? getCachedPreview(userId, lightbox.id, 1536) : null}
          historyId={lightbox.id}
          userId={userId}
          prompt={lightbox.prompt ?? ""}
          model={lightbox.model}
          filename={`shuntu-${lightbox.model}-${lightbox.id}.png`}
          onClose={() => setLightbox(null)}
        />
      )}
      {heroLightbox && generatedUrl && (
        <Lightbox
          downloadSrc={generatedUrl}
          fallbackSrc={generatedUrl}
          prompt={heroPrompt}
          model={heroModel}
          filename={`shuntu-${Date.now()}.png`}
          onClose={() => setHeroLightbox(false)}
        />
      )}
    </main>
  );
}

function HeroAction({
  children,
  label,
  onClick,
}: {
  children: React.ReactNode;
  label: string;
  onClick: () => void;
}) {
  return (
    <button
      onClick={onClick}
      title={label}
      className="glass flex items-center gap-1.5 rounded-lg px-2.5 py-1.5 text-[11px] font-medium text-foreground/90 transition-colors hover:bg-primary/20 hover:text-primary"
    >
      {children}
      <span>{label}</span>
    </button>
  );
}

function EmptyPlaceholder() {
  return (
    <div className="flex h-full w-full flex-col items-center justify-center gap-4 bg-gradient-to-br from-surface to-surface-elevated">
      <div className="flex h-20 w-20 items-center justify-center rounded-2xl border border-border/60 bg-white/[0.02]">
        <ImageIcon className="h-8 w-8 text-muted-foreground/60" strokeWidth={1.5} />
      </div>
      <div className="text-center">
        <div className="text-sm font-medium text-foreground/80">生成的图片将在这里显示</div>
        <div className="mt-1.5 text-xs font-light text-muted-foreground">
          在左侧输入提示词，点击按钮开始体验
        </div>
      </div>
    </div>
  );
}

const TERMINAL_LINES_POOL = [
  "[boot] initializing inference pipeline...",
  "[cuda] detected 8x NVIDIA H100 80GB HBM3",
  "[alloc] reserving 73.4 GiB VRAM on node-07",
  "[model] loading GPT-Image-2 weights (12.7B params)",
  "[model] mmap shards: 0001/0042 ... 0042/0042 OK",
  "[vae] warming latent decoder (f8, ch=4)",
  "[clip] tokenizing prompt → 87 tokens",
  "[clip] encoding text embeddings [1, 77, 768]",
  "[ref] parsing reference image features...",
  "[ref] extracting style codes via DINOv2-L/14",
  "[ref] semantic similarity = 0.913",
  "[sched] dispatching to GPU cluster (region: ap-east-1)",
  "[queue] task accepted, priority=high",
  "[diffuse] sampler=DPM++ 2M Karras, steps=28",
  "[diffuse] cfg=7.5, seed=0x8f3a1c92",
  "[diffuse] step 04/28 σ=14.61 loss=0.0823",
  "[diffuse] step 12/28 σ=6.42  loss=0.0411",
  "[diffuse] step 20/28 σ=2.18  loss=0.0192",
  "[refine] high-frequency detail denoising...",
  "[refine] edge-aware sharpening kernel applied",
  "[refine] color tone calibration ΔE=1.23",
  "[upscale] ESRGAN x2 → 2048×2048",
  "[safety] NSFW classifier: clean (0.002)",
  "[safety] watermark embedded (invisible)",
  "[encode] PNG quality=95, optimizing palette",
  "[upload] streaming to CDN edge node...",
  "[done] artifact ready, finalizing handoff",
];

const GENERATION_TIPS = [
  "AI 正在创作中，请稍候",
  "正在优化画面细节",
  "正在渲染高清图像",
  "正在处理光影与质感",
  "正在润色构图与色彩",
  "图片完成后将在这里显示",
];

function QueueProgress({
  progress,
  imageLoading = false,
  complete = false,
  onComplete,
}: {
  progress: GenProgress | null;
  imageLoading?: boolean;
  complete?: boolean;
  onComplete?: () => void;
}) {
  const elapsed = progress?.elapsedSec ?? 0;

  // initialPos / renderBudget 优先从 progress 中读取（已在 ControlPanel 持久化），
  // 这样刷新页面恢复任务时，UI 显示的"第 N 位"和渲染百分比保持一致。
  const [fallbackPos] = useState(() => 5 + Math.floor(Math.random() * 14));
  const [fallbackBudget] = useState(() => 12 + Math.floor(Math.random() * 10));
  const initialPos = progress?.initialPos ?? fallbackPos;
  const renderBudget = progress?.renderBudget ?? fallbackBudget;

  const inputStage = progress?.stage;
  const taskId = progress?.taskId;
  const [display, setDisplay] = useState(() =>
    advanceGenerationProgress(
      null,
      { ...progress, initialPos, renderBudget, imageLoading, complete },
      Date.now(),
    ),
  );
  useEffect(() => {
    const update = () => {
      setDisplay((previous) =>
        advanceGenerationProgress(
          previous,
          {
            stage: inputStage,
            taskId,
            elapsedSec: elapsed,
            initialPos,
            renderBudget,
            imageLoading,
            complete,
          },
          Date.now(),
        ),
      );
    };
    update();
    const id = window.setInterval(update, 250);
    return () => window.clearInterval(id);
  }, [inputStage, taskId, elapsed, initialPos, renderBudget, imageLoading, complete]);
  useEffect(() => {
    if (!complete || !onComplete) return;
    const id = window.setTimeout(onComplete, 200);
    return () => window.clearTimeout(id);
  }, [complete, onComplete]);
  const stage = inputStage ?? display.stage;
  const queuePos = display.queuePos;
  const isRendering = display.renderStartedAt !== null;
  const pct = complete ? 100 : Math.min(99, Math.floor(display.percent));

  // 终端滚动日志：每 ~450ms 追加一行
  const [logs, setLogs] = useState<string[]>(() => [TERMINAL_LINES_POOL[0]]);
  useEffect(() => {
    let i = 1;
    const id = setInterval(() => {
      setLogs((prev) => {
        const line = TERMINAL_LINES_POOL[i % TERMINAL_LINES_POOL.length];
        i++;
        const next = [...prev, line];
        return next.length > 60 ? next.slice(next.length - 60) : next;
      });
    }, 420);
    return () => clearInterval(id);
  }, []);
  const logEndRef = useRef<HTMLDivElement | null>(null);
  useEffect(() => {
    logEndRef.current?.scrollIntoView({ behavior: "smooth", block: "end" });
  }, [logs]);

  const LONG_WAIT_TIP = "复杂画面生成需要一点时间，请保持页面打开";
  const [tipIdx, setTipIdx] = useState(0);
  useEffect(() => {
    const id = setInterval(
      () => {
        setTipIdx(
          (i) =>
            (i + 1 + Math.floor(Math.random() * (GENERATION_TIPS.length - 1))) %
            GENERATION_TIPS.length,
        );
      },
      3500 + Math.floor(Math.random() * 1500),
    );
    return () => clearInterval(id);
  }, []);
  const currentTip = complete
    ? "图片已就绪"
    : imageLoading
      ? "图片已生成，正在加载原图"
      : display.elapsedSec > 45
        ? LONG_WAIT_TIP
        : GENERATION_TIPS[tipIdx];

  const stageLabel = complete
    ? "已完成"
    : imageLoading
      ? "加载原图"
      : stage === "polling"
        ? "网络重试"
        : isRendering
          ? "生成中"
          : stage === "submitting"
            ? "提交中"
            : "排队中";

  const steps: Array<{ key: GenProgress["stage"]; label: string }> = [
    { key: "submitting", label: "提交" },
    { key: "queued", label: "排队" },
    { key: "rendering", label: "渲染" },
  ];
  const stageIndex = complete
    ? steps.length
    : isRendering || imageLoading
      ? 2
      : stage === "polling"
        ? 1
        : steps.findIndex((s) => s.key === stage);

  return (
    <div
      className={`relative h-full w-full overflow-hidden bg-[#03110c] transition-opacity duration-200 ${complete ? "opacity-0" : "opacity-100"}`}
    >
      {/* 背景：网格 + 径向光晕 + 扫描线 */}
      <div
        className="absolute inset-0 opacity-[0.35]"
        style={{
          backgroundImage:
            "linear-gradient(rgba(74,222,128,0.08) 1px, transparent 1px), linear-gradient(90deg, rgba(74,222,128,0.08) 1px, transparent 1px)",
          backgroundSize: "32px 32px",
        }}
      />
      <div
        className="absolute inset-0"
        style={{
          background:
            "radial-gradient(ellipse at 50% 40%, rgba(34,197,94,0.18), transparent 60%), radial-gradient(ellipse at 80% 90%, rgba(16,185,129,0.12), transparent 55%)",
        }}
      />
      <div
        className="pointer-events-none absolute inset-0 mix-blend-overlay opacity-30"
        style={{
          backgroundImage:
            "repeating-linear-gradient(0deg, rgba(255,255,255,0.04) 0 1px, transparent 1px 3px)",
        }}
      />
      {/* 终端日志滚动 */}
      <div className="pointer-events-none absolute inset-0 overflow-hidden">
        <div className="scrollbar-thin absolute inset-x-0 bottom-0 top-0 overflow-hidden px-6 py-4 font-mono text-[10.5px] leading-relaxed text-emerald-300/55">
          <div className="flex flex-col">
            {logs.map((line, idx) => {
              const isLast = idx === logs.length - 1;
              const dim = idx < logs.length - 8;
              return (
                <div
                  key={idx}
                  className={`whitespace-pre tracking-tight ${dim ? "opacity-30" : "opacity-90"} ${isLast ? "text-emerald-200" : ""}`}
                >
                  <span className="text-emerald-500/60">{String(idx).padStart(4, "0")}</span>
                  <span className="mx-2 text-emerald-500/40">│</span>
                  <span>{line}</span>
                  {isLast && (
                    <span className="ml-1 inline-block h-3 w-1.5 -mb-[2px] animate-pulse bg-emerald-300/80" />
                  )}
                </div>
              );
            })}
            <div ref={logEndRef} />
          </div>
          {/* 顶部渐隐遮罩 */}
          <div className="absolute inset-x-0 top-0 h-32 bg-gradient-to-b from-[#03110c] to-transparent" />
        </div>
      </div>
      {/* 中心信息卡 */}
      <div className="absolute inset-0 -translate-x-full animate-[shimmer_2s_infinite] bg-gradient-to-r from-transparent via-emerald-400/10 to-transparent" />
      <div className="absolute inset-0 z-10 flex flex-col items-center justify-center gap-5 px-6">
        <div className="glass-elevated flex w-full max-w-md flex-col items-center gap-5 rounded-2xl border border-emerald-400/20 bg-black/40 px-6 py-6 shadow-glow backdrop-blur-xl">
          <div className="relative flex h-16 w-16 items-center justify-center rounded-2xl bg-gradient-aurora shadow-glow">
            <Sparkles className="h-7 w-7 animate-pulse text-primary-foreground" />
          </div>

          {/* Stage badge */}
          <div className="flex items-center gap-2 rounded-full border border-primary/30 bg-primary/10 px-3 py-1">
            <ListOrdered className="h-3.5 w-3.5 text-primary" />
            <span className="text-[11px] font-semibold tracking-wide text-primary">
              {stageLabel}
            </span>
            {complete ? (
              <CheckCircle2 className="h-3 w-3 text-primary" />
            ) : (
              <Loader2 className="h-3 w-3 animate-spin text-primary" />
            )}
          </div>

          {/* 主信息：排队位次 / 生成百分比 */}
          {isRendering || imageLoading || complete ? (
            <div className="text-center">
              <div className="font-display text-3xl font-semibold tracking-tight text-foreground">
                {pct}%
              </div>
              <div className="mt-1 text-xs font-light text-muted-foreground transition-opacity duration-500">
                {currentTip}
              </div>
            </div>
          ) : (
            <div className="text-center">
              <div className="font-display text-3xl font-semibold tracking-tight text-foreground">
                正在排队 · 第 <span className="text-primary">{queuePos}</span> 位
              </div>
              <div className="mt-1 text-xs font-light text-muted-foreground transition-opacity duration-500">
                {currentTip}
              </div>
            </div>
          )}

          {/* 进度条 */}
          <div
            role="progressbar"
            aria-label="图片生成进度"
            aria-valuemin={0}
            aria-valuemax={100}
            aria-valuenow={pct}
            className="h-2 w-full max-w-md overflow-hidden rounded-full bg-white/5"
          >
            <div
              className="h-full rounded-full bg-gradient-aurora shadow-glow transition-all duration-700 ease-out"
              style={{ width: `${pct}%` }}
            />
          </div>

          {/* Steps tracker */}
          <div className="flex w-full max-w-md items-center justify-between gap-2">
            {steps.map((s, i) => {
              const done = i < stageIndex;
              const active = i === stageIndex;
              return (
                <div key={s.key} className="flex flex-1 items-center gap-2">
                  <div
                    className={`flex h-6 w-6 items-center justify-center rounded-full border text-[10px] font-semibold transition-colors ${done ? "border-primary bg-primary text-primary-foreground" : active ? "border-primary bg-primary/20 text-primary" : "border-border bg-white/[0.03] text-muted-foreground"}`}
                  >
                    {done ? <CheckCircle2 className="h-3.5 w-3.5" /> : i + 1}
                  </div>
                  <span
                    className={`text-[11px] ${active ? "text-foreground" : done ? "text-foreground/80" : "text-muted-foreground"}`}
                  >
                    {s.label}
                  </span>
                  {i < steps.length - 1 && (
                    <div className={`mx-1 h-px flex-1 ${done ? "bg-primary" : "bg-border"}`} />
                  )}
                </div>
              );
            })}
          </div>

          {/* Meta line（不显示具体耗时，仅保留任务编号供排查） */}
          <div className="flex items-center gap-3 font-mono text-[10px] text-muted-foreground">
            {display.taskId ? (
              <span>任务 {display.taskId.slice(0, 8)}…</span>
            ) : (
              <span>正在与生成节点通信…</span>
            )}
          </div>
          <div className="text-[10px] font-light text-emerald-200/50">
            您可以继续浏览历史记录，结果会在这里自动显示
          </div>
        </div>
      </div>
    </div>
  );
}

function GeneratedPreviewImage({
  previewSrc,
  thumbnailSrc,
  fallbackSrc,
  thumbnailLoading = false,
  historyId,
  userId,
  previewSize = 480,
  alt,
  className,
  imageClassName,
  onReady,
  onFailed,
  showLoadingOverlay = true,
}: {
  previewSrc?: string | null;
  thumbnailSrc?: string | null;
  fallbackSrc: string;
  thumbnailLoading?: boolean;
  historyId?: string | null;
  userId?: string | null;
  previewSize?: PreviewSize;
  alt: string;
  className?: string;
  imageClassName?: string;
  onReady?: () => void;
  onFailed?: () => void;
  showLoadingOverlay?: boolean;
}) {
  const [resolvedPreviewSrc, setResolvedPreviewSrc] = useState<string | null>(
    thumbnailSrc ?? (historyId ? fallbackSrc || null : (previewSrc ?? fallbackSrc ?? null)),
  );
  const [previewRequestFailed, setPreviewRequestFailed] = useState(false);
  const src = thumbnailSrc ?? resolvedPreviewSrc ?? fallbackSrc;
  const [loading, setLoading] = useState(!!src || thumbnailLoading);
  const [failed, setFailed] = useState(false);

  useEffect(() => {
    setResolvedPreviewSrc(
      thumbnailSrc ?? (historyId ? fallbackSrc || null : (previewSrc ?? fallbackSrc ?? null)),
    );
    setPreviewRequestFailed(false);
    setFailed(false);
    if (!historyId || !userId) return;

    let cancelled = false;
    if (!fallbackSrc) setLoading(true);
    setFailed(false);
    void loadHistoryPreview(userId, historyId, previewSize)
      .then((url) => {
        if (!cancelled) {
          setResolvedPreviewSrc(url);
          setLoading(false);
        }
      })
      .catch(() => {
        if (!cancelled) {
          setPreviewRequestFailed(true);
          setLoading(false);
          setFailed(!fallbackSrc);
        }
      });
    return () => {
      cancelled = true;
    };
  }, [historyId, userId, previewSize, previewSrc, thumbnailSrc, fallbackSrc]);

  useEffect(() => {
    const requestingHistoryPreview =
      !!historyId && !!userId && !resolvedPreviewSrc && !previewRequestFailed;
    setLoading(requestingHistoryPreview ? !fallbackSrc : !!src || thumbnailLoading);
    setFailed(
      (previewRequestFailed && !fallbackSrc) ||
        (!src && !thumbnailLoading && !requestingHistoryPreview),
    );
  }, [
    historyId,
    userId,
    resolvedPreviewSrc,
    src,
    thumbnailLoading,
    previewRequestFailed,
    fallbackSrc,
  ]);

  return (
    <div className={`relative h-full w-full overflow-hidden bg-black ${className ?? ""}`}>
      {src && (
        <img
          key={src}
          src={src}
          alt={alt}
          onLoad={() => {
            setLoading(false);
            setFailed(false);
            onReady?.();
          }}
          onError={() => {
            if (src !== fallbackSrc && fallbackSrc) {
              setResolvedPreviewSrc(fallbackSrc);
              setPreviewRequestFailed(true);
              setLoading(true);
              return;
            }
            setLoading(false);
            setFailed(true);
            onFailed?.();
          }}
          className={`${imageClassName ?? "h-full w-full object-contain"} transition-opacity duration-200 ${loading || failed ? "opacity-0" : "opacity-100"}`}
        />
      )}
      {loading && !failed && showLoadingOverlay && (
        <div className="absolute inset-0 flex flex-col items-center justify-center gap-2 text-xs text-white/75">
          <Loader2 className="h-5 w-5 animate-spin text-primary" />
          <span>图片加载中...</span>
        </div>
      )}
      {failed && (
        <div className="absolute inset-0 flex items-center justify-center text-xs text-white/75">
          图片加载失败
        </div>
      )}
    </div>
  );
}

function Lightbox({
  downloadSrc,
  fallbackSrc,
  previewUrl,
  thumbnailSrc,
  thumbnailLoading = false,
  prompt,
  model,
  filename,
  onClose,
  historyId,
  userId,
}: {
  downloadSrc: string;
  fallbackSrc: string;
  previewUrl?: string | null;
  thumbnailSrc?: string;
  thumbnailLoading?: boolean;
  prompt: string;
  model: string;
  filename: string;
  onClose: () => void;
  historyId?: string;
  userId?: string | null;
}) {
  const [previewSrc, setPreviewSrc] = useState<string | null>(
    thumbnailSrc ?? previewUrl ?? fallbackSrc,
  );
  const [previewLoading, setPreviewLoading] = useState(!previewSrc);

  useEffect(() => {
    const nextSrc = thumbnailSrc ?? previewUrl ?? fallbackSrc;
    setPreviewSrc(nextSrc);
    setPreviewLoading(!nextSrc);
  }, [previewUrl, thumbnailSrc, fallbackSrc]);

  useEffect(() => {
    if (!historyId || !userId) return;
    let cancelled = false;
    void loadHistoryPreview(userId, historyId, 1536)
      .then((url) => {
        if (!cancelled) {
          setPreviewSrc(url);
          setPreviewLoading(false);
        }
      })
      .catch(() => {
        if (!cancelled) {
          setPreviewSrc(null);
          setPreviewLoading(false);
        }
      });
    return () => {
      cancelled = true;
    };
  }, [historyId, userId]);

  useEffect(() => {
    const handleKeyDown = (event: KeyboardEvent) => {
      if (event.key !== "Escape") return;
      event.preventDefault();
      event.stopPropagation();
      event.stopImmediatePropagation();
      onClose();
    };
    window.addEventListener("keydown", handleKeyDown, true);
    return () => window.removeEventListener("keydown", handleKeyDown, true);
  }, [onClose]);

  if (typeof document === "undefined") return null;

  return createPortal(
    <div
      data-lightbox-root
      onPointerDown={(e) => e.stopPropagation()}
      onMouseDown={(e) => e.stopPropagation()}
      onClick={(e) => {
        e.stopPropagation();
        onClose();
      }}
      className="fixed inset-0 z-[1000] flex items-center justify-center overflow-hidden bg-background/80 p-3 backdrop-blur-xl animate-[fade-in_0.2s_ease-out] sm:p-6"
    >
      <div
        onClick={(e) => e.stopPropagation()}
        className="glass-elevated relative flex h-[92dvh] max-h-[calc(100dvh-3rem)] w-full max-w-[94vw] min-h-0 flex-col gap-4 overflow-hidden rounded-2xl p-2 sm:flex-row"
      >
        <div className="flex min-h-0 min-w-0 flex-1 items-center justify-center overflow-hidden rounded-xl bg-black">
          <GeneratedPreviewImage
            previewSrc={previewSrc}
            fallbackSrc={fallbackSrc}
            thumbnailSrc={thumbnailSrc}
            thumbnailLoading={thumbnailLoading || previewLoading}
            previewSize={1536}
            alt={prompt}
            className="flex min-h-0 min-w-0 flex-1 items-center justify-center rounded-xl"
            imageClassName="h-auto w-auto max-h-full max-w-full object-contain object-center"
          />
        </div>
        <div className="flex max-h-[40%] min-h-0 w-full shrink-0 flex-col overflow-y-auto p-4 sm:max-h-none sm:w-72">
          <div className="flex items-center justify-between">
            <span className="self-start rounded-full bg-primary/10 px-2.5 py-1 text-[10px] font-semibold tracking-wider text-primary">
              {model}
            </span>
            <button
              onPointerDown={(e) => {
                e.preventDefault();
                e.stopPropagation();
              }}
              onMouseDown={(e) => {
                e.preventDefault();
                e.stopPropagation();
              }}
              onClick={(e) => {
                e.preventDefault();
                e.stopPropagation();
                onClose();
              }}
              className="pointer-events-auto relative z-[1001] rounded-md p-1.5 text-muted-foreground hover:bg-white/5 hover:text-foreground"
            >
              <X className="h-4 w-4" />
            </button>
          </div>
          <div className="mt-4 text-[10px] font-medium uppercase tracking-wider text-muted-foreground">
            提示词
          </div>
          <p className="mt-2 max-h-60 overflow-y-auto text-sm font-light leading-relaxed">
            {prompt || "（无提示词）"}
          </p>
          <div className="mt-auto flex flex-col gap-2 pt-4">
            <button
              onClick={() => downloadImage(downloadSrc, filename)}
              className="flex items-center justify-center gap-2 rounded-lg bg-gradient-aurora px-3 py-2.5 text-xs font-semibold text-primary-foreground shadow-glow"
            >
              <Download className="h-3.5 w-3.5" /> 下载
            </button>
            <button
              onClick={() => copyToClipboard(prompt)}
              className="flex items-center justify-center gap-2 rounded-lg border border-border bg-white/[0.03] px-3 py-2.5 text-xs font-medium hover:bg-white/[0.06]"
            >
              <Copy className="h-3.5 w-3.5" /> 复制提示词
            </button>
            <button
              onClick={() => previewSrc && window.open(previewSrc, "_blank", "noopener,noreferrer")}
              className="flex items-center justify-center gap-2 rounded-lg border border-border bg-white/[0.03] px-3 py-2.5 text-xs font-medium hover:bg-white/[0.06]"
            >
              <ArrowUpRight className="h-3.5 w-3.5" /> 新标签打开
            </button>
          </div>
        </div>
      </div>
    </div>,
    document.body,
  );
}
