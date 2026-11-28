import type { D1Database } from "@/lib/auth-password";
import {
  rolesFor,
  requireRole,
  readAuthUser,
  readAuthUsers,
  setUserDisabled,
  replacePassword,
  listAdminIdentities,
  addAdminIdentity,
  removeAdminIdentity,
} from "@/lib/d1-bearer-auth";
import { createServerFn } from "@tanstack/react-start";
import { z } from "zod";
import { requireD1Auth } from "@/lib/d1-auth-middleware";
import { getConfiguredRechargePackage } from "@/lib/recharge-packages";
import { getModelSecretStatus, resolveModelSecret } from "@/lib/model-secrets";
import {
  buildBananaProviderPayload,
  extractBananaImageData,
  getBananaProviderUrl,
  isBananaModelConfig,
} from "@/lib/banana-provider-contract";

import { checkPromptSafety, SAFETY_SERVER_BLOCK_MESSAGE } from "@/lib/promptSafety";
import {
  pollFoxApiTask,
  submitFoxApiImageEdit,
  submitFoxApiImageGenerationTask,
} from "@/lib/foxapi-backup";
import {
  buildGptImageProProviderPayload,
  GPT_IMAGE_PRO_MODEL_KEY,
  GPT_IMAGE_PRO_VBL_EDITS_URL,
  GPT_IMAGE_PRO_VBL_GENERATIONS_URL,
  validateGptImageProProviderPayload,
} from "@/lib/gpt-image-pro-provider-contract";
import { archiveGeneratedImageToR2 } from "@/lib/r2-image-archive";
import {
  GENERATION_UNCONFIRMED_MESSAGE,
  isGenerationConfirmationOverdue,
  isGenerationSubmissionUnconfirmed,
  isGenerationTaskExpired,
} from "@/lib/generation-task-status";
import type {
  AdminConfigDatabase,
  BusinessDatabase,
  GenerationTask,
  ImagePreviewMode,
  ModelConfig,
  JsonValue,
  RechargePackage,
} from "@/lib/business-database";
import { creditsToCentiCredit } from "@/lib/business-database";
import {
  createBusinessDatabaseFromContext,
  getCloudflareEnvFromContext,
} from "@/lib/business-database-router";

const FOXAPI_BACKUP_MODEL_KEY = "gpt-image-2-backup";
const GPT_IMAGE_2_BACKUP_MODEL_KEY = "gpt_image_2_backup";
const GPT_IMAGE_2_BACKUP_EDIT_URL = "https://image1.vibelearning.top/v1/images/edits";

function sanitizeUpstreamExtraParams(extraParams: unknown): Record<string, JsonValue> {
  if (!extraParams || typeof extraParams !== "object" || Array.isArray(extraParams)) return {};
  const sanitized: Record<string, JsonValue> = {};
  for (const [key, value] of Object.entries(extraParams as Record<string, JsonValue>)) {
    if (key.startsWith("ui_")) continue;
    sanitized[key] = value;
  }
  return sanitized;
}

function getBusinessDb(context: unknown): BusinessDatabase {
  return createBusinessDatabaseFromContext(
    context as Parameters<typeof createBusinessDatabaseFromContext>[0],
  );
}

function getD1ConfigDb(context: unknown): BusinessDatabase & AdminConfigDatabase {
  const db = getBusinessDb(context);
  if (db.primary !== "d1") throw new Error("后台配置写入需要 DATABASE_PRIMARY=d1");
  return db as BusinessDatabase & AdminConfigDatabase;
}

async function stableTextHash(value: string): Promise<string> {
  const bytes = new TextEncoder().encode(value);
  const digest = await crypto.subtle.digest("SHA-256", bytes);
  return Array.from(new Uint8Array(digest), (byte) => byte.toString(16).padStart(2, "0")).join("");
}

function asRecord(value: unknown): Record<string, JsonValue> {
  return value && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, JsonValue>)
    : {};
}

async function getBusinessModel(
  db: BusinessDatabase,
  modelKey: string,
  includeSecrets = false,
): Promise<ModelConfig | null> {
  const models = await db.listModelsConfig({
    includeSecrets,
    enabledOnly: false,
  });
  return models.find((model) => model.model_key === modelKey) ?? null;
}

function getConfiguredModelApiKey(model: ModelConfig): string {
  if (model.model_key === FOXAPI_BACKUP_MODEL_KEY) return "";
  return resolveModelSecret(model.secret_ref);
}

function isConfiguredBananaModel(model: ModelConfig): boolean {
  return isBananaModelConfig(model) || model.secret_ref === "vibelearning:banana";
}

function buildModelUpstreamHeaders(pureApiKey: string, banana: boolean): Record<string, string> {
  return {
    "Content-Type": "application/json",
    Authorization: banana ? `Bearer ${pureApiKey}` : pureApiKey,
  };
}

function bananaUpstreamError(status: number): string {
  if (status === 403) {
    return "供应商拒绝此模型访问（403）。请确认当前 Banana Key 所属分组已开通所选模型；如果分组已开通，请联系供应商核查该 Key 的模型权限。";
  }
  return friendlyUpstreamError(status);
}

async function attachImageToConsumedHistory(input: {
  db: BusinessDatabase;
  userId: string;
  modelName: string;
  imageUrl: string;
  historyId: string | null;
}) {
  if (input.historyId) {
    await input.db.setGenerationHistoryImageUrl({
      historyId: input.historyId,
      userId: input.userId,
      imageUrl: input.imageUrl,
    });
    return;
  }
  if (input.db.primary === "d1") return;
  await input.db.setLatestGenerationHistoryImageUrl({
    userId: input.userId,
    modelName: input.modelName,
    imageUrl: input.imageUrl,
  });
}

async function assertAdmin(userId: string) {
  await requireRole(userId, ["admin", "founder"]);
}

async function assertFounder(userId: string) {
  await requireRole(userId, ["founder"]);
}

function getBeijingDayRange(now = new Date()) {
  const beijingOffsetMs = 8 * 60 * 60 * 1000;
  const beijingNow = new Date(now.getTime() + beijingOffsetMs);
  const year = beijingNow.getUTCFullYear();
  const month = beijingNow.getUTCMonth();
  const day = beijingNow.getUTCDate();
  const startUtcMs = Date.UTC(year, month, day, 0, 0, 0, 0) - beijingOffsetMs;
  const endUtcMs = startUtcMs + 24 * 60 * 60 * 1000;

  return {
    startUtc: new Date(startUtcMs).toISOString(),
    endUtc: new Date(endUtcMs).toISOString(),
  };
}

// --- Users ---
export const adminListUsers = createServerFn({ method: "POST" })
  .middleware([requireD1Auth])
  .handler(async ({ context }) => {
    await assertAdmin(context.userId);
    const db = getBusinessDb(context);
    if (db.primary !== "d1" || !db.listAdminUserBusinessRows)
      throw new Error("admin user listing requires D1 primary");
    const profiles = await db.listAdminUserBusinessRows();
    const banMap = new Map<string, boolean>();
    try {
      let page = 1;
      while (page < 20) {
        const { data: au, error: aerr } = await readAuthUsers({
          page,
          perPage: 1000,
        });
        if (aerr) break;
        for (const u of au?.users ?? []) {
          const until = u.banned_until as string | null | undefined;
          banMap.set(u.id, !!until && new Date(until).getTime() > Date.now());
        }
        if (!au || au.users.length < 1000) break;
        page++;
      }
    } catch {
      /* ignore */
    }

    return profiles.map((profile) => ({
      ...profile,
      is_banned: banMap.get(profile.id) ?? false,
    }));
  });

export const adminGetUserCreditUsageLogs = createServerFn({ method: "POST" })
  .middleware([requireD1Auth])
  .inputValidator((d) =>
    z
      .object({
        userId: z.string().uuid(),
        limit: z.number().int().min(1).max(100).optional(),
        offset: z.number().int().min(0).optional(),
      })
      .parse(d),
  )
  .handler(async ({ context, data }) => {
    await assertAdmin(context.userId);
    const limit = Math.min(100, Math.max(1, Number(data.limit ?? 50)));
    const offset = Math.max(0, Number(data.offset ?? 0));
    const db = getBusinessDb(context);
    if (db.primary !== "d1" || !db.listAdminCreditUsageLogs)
      throw new Error("admin usage logs require D1 primary");
    const { rows, total } = await db.listAdminCreditUsageLogs({
      userId: data.userId,
      limit,
      offset,
    });

    return {
      items: rows,
      total,
      limit,
      offset,
    };
  });

export const adminBanUser = createServerFn({ method: "POST" })
  .middleware([requireD1Auth])
  .inputValidator((d) => z.object({ userId: z.string().uuid(), banned: z.boolean() }).parse(d))
  .handler(async ({ data, context }) => {
    await assertAdmin(context.userId);
    const roles = (await rolesFor(data.userId)).map((role) => ({ role }));
    if ((roles ?? []).some((r) => r.role === "founder")) {
      throw new Error("不能封禁创始人账号");
    }
    await setUserDisabled(data.userId, data.banned);
    return { ok: true, banned: data.banned };
  });

export const adminDeleteUser = createServerFn({ method: "POST" })
  .middleware([requireD1Auth])
  .inputValidator((d) => z.object({ userId: z.string().uuid() }).parse(d))
  .handler(async ({ data, context }) => {
    await assertAdmin(context.userId);
    if (data.userId === context.userId) throw new Error("不能停用自己");
    if ((await rolesFor(data.userId)).includes("founder")) throw new Error("不能停用创始人账号");
    await setUserDisabled(data.userId, true);
    return { ok: true, disabled: true, businessDataPreserved: true };
  });

export const adminResetPassword = createServerFn({ method: "POST" })
  .middleware([requireD1Auth])
  .inputValidator((d) =>
    z
      .object({
        userId: z.string().uuid(),
        newPassword: z.string().min(10).max(256),
      })
      .parse(d),
  )
  .handler(async ({ data, context }) => {
    await assertAdmin(context.userId);
    await replacePassword(data.userId, data.newPassword);
    return { ok: true };
  });

export const adminAdjustCredits = createServerFn({ method: "POST" })
  .middleware([requireD1Auth])
  .inputValidator((d) =>
    z
      .object({
        requestId: z.string().uuid(),
        userId: z.string().uuid(),
        delta: z.number().int().min(-1000000).max(1000000),
      })
      .parse(d),
  )
  .handler(async ({ data, context }) => {
    await assertAdmin(context.userId);
    const db = getBusinessDb(context);
    if (db.primary !== "d1") throw new Error("admin credit adjustment requires D1 primary");
    return await db.adjustCreditsByAdmin({
      adminUserId: context.userId,
      requestId: data.requestId,
      userId: data.userId,
      delta: data.delta,
    });
  });

// --- Coupons ---
export const adminListCoupons = createServerFn({ method: "POST" })
  .middleware([requireD1Auth])
  .handler(async ({ context }) => {
    await assertAdmin(context.userId);
    const db = getBusinessDb(context);
    if (db.primary !== "d1" || !db.listAdminCoupons)
      throw new Error("admin coupon listing requires D1 primary");
    const rows = await db.listAdminCoupons();
    const presentEmail = (value: unknown) =>
      typeof value === "string" && value.trim().length > 0 ? value : null;
    const missingEmailUserIds = Array.from(
      new Set(
        rows
          .filter(
            (coupon) => coupon.is_used && coupon.used_by && !presentEmail(coupon.used_by_email),
          )
          .map((coupon) => coupon.used_by as string),
      ),
    );

    if (missingEmailUserIds.length === 0) return rows;

    const emailByUserId = new Map<string, string | null>();
    await Promise.all(
      missingEmailUserIds.map(async (userId) => {
        const { data: authUser } = await readAuthUser(userId);
        emailByUserId.set(userId, authUser.user?.email ?? null);
      }),
    );

    return rows.map((coupon) => ({
      ...coupon,
      used_by_email:
        presentEmail(coupon.used_by_email) ?? emailByUserId.get(coupon.used_by!) ?? null,
    }));
  });

export const adminDeleteCoupon = createServerFn({ method: "POST" })
  .middleware([requireD1Auth])
  .inputValidator((d) => z.object({ couponId: z.string().uuid() }).parse(d))
  .handler(async ({ data, context }) => {
    await assertAdmin(context.userId);
    const db = getBusinessDb(context);
    if (db.primary !== "d1" || !db.deleteAdminCoupon)
      throw new Error("admin coupon deletion requires D1 primary");
    await db.deleteAdminCoupon(data.couponId);
    return { ok: true };
  });

export const adminGenerateCoupons = createServerFn({ method: "POST" })
  .middleware([requireD1Auth])
  .inputValidator((d) =>
    z
      .object({
        count: z.number().int().min(1).max(500),
        amount: z.number().int().min(1).max(1000000),
      })
      .parse(d),
  )
  .handler(async ({ data, context }) => {
    await assertAdmin(context.userId);
    const db = getBusinessDb(context);
    if (db.primary !== "d1" || !db.generateAdminCoupons)
      throw new Error("admin coupon generation requires D1 primary");
    return await db.generateAdminCoupons({
      count: data.count,
      amount: data.amount,
      createdBy: context.userId,
    });
  });

// --- Redeem (user) ---
// Calls the secure RPC `redeem_gift_card`. The function runs inside a
// transaction with FOR UPDATE row locking and writes an audit row to
// `redeem_logs`. No direct table writes happen from the client.
export const redeemCoupon = createServerFn({ method: "POST" })
  .middleware([requireD1Auth])
  .inputValidator((d) =>
    z
      .object({
        code: z
          .string()
          .min(3)
          .max(64)
          .regex(/^[A-Za-z0-9_-]+$/),
      })
      .parse(d),
  )
  .handler(async ({ data, context }) => {
    const db = getBusinessDb(context);
    const res = await db.redeemCoupon({
      userId: context.userId,
      userEmail: (context.claims as { email?: string } | undefined)?.email ?? null,
      code: data.code.trim(),
    });
    return { success: res.success, message: res.message, amount: res.amount };
  });

// --- Models config (PUBLIC: safe columns only, no api_key) ---
export const listModelsConfig = createServerFn({ method: "POST" })
  .middleware([requireD1Auth])
  .handler(async ({ context }) => {
    const db = getBusinessDb(context);
    const models = await db.listModelsConfig({
      enabledOnly: true,
      includeSecrets: false,
    });
    return models.map(({ secret_ref: _secretRef, ...model }) => ({
      ...model,
      secret_ref: _secretRef ?? null,
    }));
  });

// Admin variant: adapter metadata and configured state; no provider key values
export const adminListModelsConfig = createServerFn({ method: "POST" })
  .middleware([requireD1Auth])
  .handler(async ({ context }) => {
    await assertAdmin(context.userId);
    const models = await getBusinessDb(context).listModelsConfig({
      enabledOnly: false,
      includeSecrets: true,
    });
    // Provider keys remain server-side; editing metadata must not round-trip a key.
    return models.map(({ api_key: _legacyKey, secret_ref: _secretRef, ...model }) => ({
      ...model,
      secret_ref: _secretRef ?? null,
      secret_configured: getModelSecretStatus(_secretRef),
      secret_source: _secretRef ? "worker_secret" : "missing",
    }));
  });

export const adminUpdateModelPrice = createServerFn({ method: "POST" })
  .middleware([requireD1Auth])
  .inputValidator((d) =>
    z.object({ id: z.string().uuid(), cost: z.number().min(0).max(100000) }).parse(d),
  )
  .handler(async ({ data, context }) => {
    await assertAdmin(context.userId);
    await getD1ConfigDb(context).updateModel({
      id: data.id,
      patch: { cost: creditsToCentiCredit(data.cost) },
    });
    return { ok: true };
  });

export const adminUpdateModel = createServerFn({ method: "POST" })
  .middleware([requireD1Auth])
  .inputValidator((d) =>
    z
      .object({
        id: z.string().uuid(),
        name: z.string().min(1).max(64).optional(),
        model_key: z
          .string()
          .min(1)
          .max(64)
          .regex(/^[a-zA-Z0-9_\-.]+$/)
          .optional(),
        description: z.string().max(200).nullable().optional(),
        cost: z.number().min(0).max(100000).optional(),
        api_url: z.string().min(1).max(500).nullable().optional(),
        secret_ref: z.string().max(100).nullable().optional(),
        request_format: z.enum(["async_id", "sync_url"]).optional(),
        prompt_key: z.string().min(1).max(64).optional(),
        fetch_url: z.string().min(1).max(500).nullable().optional(),
        extra_params: z.record(z.string(), z.unknown()).optional(),
        is_enabled: z.boolean().optional(),
        sort_order: z.number().int().min(0).max(10000).optional(),
      })
      .parse(d),
  )
  .handler(async ({ data, context }) => {
    await assertAdmin(context.userId);
    const { id, ...rest } = data;
    const patch = {
      ...rest,
      ...(rest.cost === undefined ? {} : { cost: creditsToCentiCredit(rest.cost) }),
    };
    await getD1ConfigDb(context).updateModel({ id, patch });
    return { ok: true };
  });

export const adminCreateModel = createServerFn({ method: "POST" })
  .middleware([requireD1Auth])
  .inputValidator((d) =>
    z
      .object({
        name: z.string().min(1).max(64),
        model_key: z
          .string()
          .min(1)
          .max(64)
          .regex(/^[a-zA-Z0-9_\-.]+$/),
        description: z.string().max(200).optional(),
        cost: z.number().min(0).max(100000).default(1),
        api_url: z.string().min(1).max(500).optional(),
        secret_ref: z.string().max(100).optional(),
        request_format: z.enum(["async_id", "sync_url"]).default("async_id"),
        prompt_key: z.string().min(1).max(64).default("prompt"),
        fetch_url: z.string().min(1).max(500).optional(),
        extra_params: z.record(z.string(), z.unknown()).optional(),
        sort_order: z.number().int().min(0).max(10000).optional(),
      })
      .parse(d),
  )
  .handler(async ({ data, context }) => {
    await assertAdmin(context.userId);
    return await getD1ConfigDb(context).createModel({
      name: data.name,
      model_key: data.model_key,
      description: data.description ?? null,
      cost: creditsToCentiCredit(data.cost),
      api_url: data.api_url ?? null,
      secret_ref: data.secret_ref ?? null,
      request_format: data.request_format,
      prompt_key: data.prompt_key,
      fetch_url: data.fetch_url ?? null,
      extra_params: data.extra_params ?? {},
      sort_order: data.sort_order ?? 999,
    });
  });

export const adminDeleteModel = createServerFn({ method: "POST" })
  .middleware([requireD1Auth])
  .inputValidator((d) => z.object({ id: z.string().uuid() }).parse(d))
  .handler(async ({ data, context }) => {
    await assertAdmin(context.userId);
    await getD1ConfigDb(context).deleteModel(data.id);
    return { ok: true };
  });

// --- Generation: deduct credits + log history (legacy, kept for compat) ---
export const consumeGeneration = createServerFn({ method: "POST" })
  .middleware([requireD1Auth])
  .inputValidator((d) =>
    z
      .object({
        modelKey: z.string().min(1).max(64),
        prompt: z.string().max(4000).optional(),
      })
      .parse(d),
  )
  .handler(async ({ data, context }) => {
    rejectIsolatedExternalOperation(context);
    const db = getBusinessDb(context);
    const row = await db.consumeCreditsForGeneration({
      userId: context.userId,
      modelKey: data.modelKey,
      prompt: data.prompt ?? "",
    });
    return {
      success: row.success,
      message: row.message,
      credits: row.credits,
      cost: row.cost,
    };
  });

// --- 获取当前用户生成历史（分页 + 缩略图）---
// 列表只返回轻量 thumbnailUrl，原图 originalImageUrl 用于详情/下载。
function buildHistoryThumbUrl(historyId: string, url: string | null | undefined): string | null {
  if (!url) return null;
  if (/^(blob:|data:)/i.test(url)) return url;
  try {
    const parsed = new URL(url);
    if (parsed.origin === "https://img.shuntu.cc" && parsed.pathname.startsWith("/generated/")) {
      return `/api/history-thumbnail/${encodeURIComponent(historyId)}?size=480`;
    }
  } catch {
    // Preserve the legacy URL below when the stored value is not absolute.
  }
  if (
    !url.includes("/storage/v1/object/public/") &&
    !url.includes("/storage/v1/render/image/public/")
  ) {
    return url;
  }
  const transformed = url.includes("/storage/v1/object/public/")
    ? url.replace("/storage/v1/object/public/", "/storage/v1/render/image/public/")
    : url;
  const sep = transformed.includes("?") ? "&" : "?";
  return `${transformed}${sep}width=480&quality=62&resize=contain`;
}

function getErrorName(error: unknown): string {
  return error instanceof Error ? error.name : typeof error;
}

export const getMyGenerationHistory = createServerFn({ method: "POST" })
  .middleware([requireD1Auth])
  .inputValidator((input: { limit?: number; offset?: number } | undefined) => ({
    limit: Math.min(50, Math.max(1, Number(input?.limit ?? 20))),
    offset: Math.max(0, Number(input?.offset ?? 0)),
  }))
  .handler(async ({ context, data }) => {
    const { userId } = context;
    const db = getBusinessDb(context);
    const { limit, offset } = data;

    // 判断是否管理员（admin / founder）
    const roles = (await rolesFor(userId))
      .filter((role) => ["admin", "founder"].includes(role))
      .map((role) => ({ role }));
    const isAdmin = !!(roles && roles.length > 0);
    const maxKeep = isAdmin ? 300 : 100;
    const maxDays = 15;
    const cutoff = new Date(Date.now() - maxDays * 24 * 60 * 60 * 1000).toISOString();

    // History reads never delete business records or archived objects.
    // 管理员可以查看所有用户的历史（用于核查违规）；普通用户只能看自己的
    if (offset >= maxKeep) {
      return {
        items: [],
        total: maxKeep,
        limit,
        offset,
        maxKeep,
        maxDays,
        isAdmin,
      };
    }
    const { rows, total: rawTotal } = await db.listGenerationHistory({
      userId: isAdmin ? undefined : userId,
      since: isAdmin ? undefined : cutoff,
      imageOnly: true,
      limit: Math.min(limit, maxKeep - offset),
      offset,
    });

    const taskIds = Array.from(
      new Set(
        (rows ?? [])
          .map((r) => r.generation_task_id)
          .filter(
            (value: unknown): value is string => typeof value === "string" && value.length > 0,
          ),
      ),
    );
    const taskReuseMap = new Map<
      string,
      { modelKey: string | null; inputParams: Record<string, JsonValue> | null }
    >();
    if (taskIds.length > 0) {
      const taskRows = await db.getGenerationTasksByIds(taskIds);
      for (const task of taskRows ?? []) {
        taskReuseMap.set(task.id, {
          modelKey: (task.model_id ?? null) as string | null,
          inputParams: (task.input_params ?? null) as Record<string, JsonValue> | null,
        });
      }
    }

    // 管理员需要显示作者信息
    let authorEmailMap = new Map<string, string | null>();
    if (isAdmin && rows && rows.length > 0) {
      const uids = Array.from(new Set(rows.map((r) => r.user_id)));
      const profs = await db.getProfilesByIds(uids);
      const profileEmailMap = new Map((profs ?? []).map((p) => [p.id, p.email ?? null]));
      authorEmailMap = new Map(uids.map((uid) => [uid, profileEmailMap.get(uid) ?? null]));
      await Promise.all(
        uids.map(async (uid) => {
          try {
            const { data: authData, error: authError } = await readAuthUser(uid);
            if (!authError && authData.user?.email) {
              authorEmailMap.set(uid, authData.user.email);
            }
          } catch {
            // Keep profiles.email fallback.
          }
        }),
      );
    }

    const items = (rows ?? []).map((r) => {
      const authorEmail = authorEmailMap.get(r.user_id) ?? null;
      return {
        id: r.id as string,
        userId: r.user_id as string,
        generationTaskId: (r.generation_task_id ?? null) as string | null,
        modelKey: r.generation_task_id
          ? (taskReuseMap.get(r.generation_task_id)?.modelKey ?? null)
          : null,
        model: r.model as string,
        prompt: (r.prompt ?? null) as string | null,
        finalPrompt: (r.prompt ?? null) as string | null,
        styleName: null as string | null,
        aspectRatio: null as string | null,
        createdAt: r.created_at as string,
        originalImageUrl: r.image_url as string,
        thumbnailUrl: buildHistoryThumbUrl(r.id, r.image_url),
        inputParams: r.generation_task_id
          ? (taskReuseMap.get(r.generation_task_id)?.inputParams ?? null)
          : null,
        status: "done" as const,
        cost: Number(r.cost ?? 0),
        authorName: null,
        authorEmail,
        // backward-compat:
        image_url: r.image_url as string,
        created_at: r.created_at as string,
      };
    });
    const total = Math.min(rawTotal ?? items.length, maxKeep);
    return { items, total, limit, offset, maxKeep, maxDays, isAdmin };
  });

export const getMyGenerationTasks = createServerFn({ method: "POST" })
  .middleware([requireD1Auth])
  .handler(async ({ context }) => {
    const { userId } = context;
    const db = getBusinessDb(context);
    await cancelExpiredUserGenerationTasks(db, userId);
    const rows = await db.listUserGenerationTasks({
      userId,
      statuses: ["queued", "running"],
      ...(isProductionConnectedGeneration() ? {} : { limit: 3 }),
      order: "asc",
    });

    const items = (rows ?? [])
      .filter((r) => !isProductionConnectedGeneration() || isCurrentGenerationTestTask(r))
      .slice(0, 4)
      .map((r) => ({
        id: r.id as string,
        requestId: r.request_id as string,
        userId: r.user_id as string,
        status:
          r.status === "running" &&
          !asRecord(r.result_payload).providerTaskId &&
          isGenerationConfirmationOverdue(r.started_at)
            ? ("unconfirmed" as const)
            : (r.status as "queued" | "running" | "succeeded" | "failed"),
        modelId: r.model_id as string,
        prompt: (r.prompt ?? null) as string | null,
        inputParams: asRecord(r.input_params),
        createdAt: r.created_at as string,
        updatedAt: r.updated_at as string,
        startedAt: (r.started_at ?? null) as string | null,
        completedAt: (r.completed_at ?? null) as string | null,
        resultImageUrl: (r.result_image_url ?? null) as string | null,
        errorCode: (r.error_code ?? null) as string | null,
        errorMessage: (r.error_message ?? null) as string | null,
        deductionStatus: (r.deduction_status ?? null) as string | null,
        deductionId: (r.deduction_id ?? null) as string | null,
      }));

    return { items, isAdmin: false };
  });

export const createGenerationTask = createServerFn({ method: "POST" })
  .middleware([requireD1Auth])
  .inputValidator((d) =>
    z
      .object({
        modelKey: z.string().min(1).max(64),
        prompt: z.string().min(1).max(4000),
        inputParams: z.record(z.string(), z.unknown()).optional(),
      })
      .parse(d),
  )
  .handler(async ({ context, data }) => {
    requireProductionConnectedGeneration(context);
    const { userId } = context;
    const db = getBusinessDb(context);
    await cancelExpiredUserGenerationTasks(db, userId);

    const activeTaskRows = await db.listUserGenerationTasks({
      userId,
      statuses: ["queued", "running"],
    });
    const activeCount = activeTaskRows.filter(isCurrentGenerationTestTask).length;
    if (activeCount >= 4) {
      throw new Error("当前已有 4 个进行中任务，请等待任务完成后再提交。");
    }

    const model = await getBusinessModel(db, data.modelKey, false);
    if (!model) throw new Error("模型不存在或已不可用。");
    if (model.is_enabled === false) throw new Error("模型不存在或已不可用。");

    const creditsRequired = Math.max(0, Number(model.cost ?? 0));
    const activeTasks = await db.listUserGenerationTasks({
      userId,
      statuses: ["queued", "running"],
      deductionStatus: "not_charged",
    });
    const reservedCredits = activeTasks.reduce(
      (sum: number, task) => sum + Number(task.credits_required ?? 0),
      0,
    );
    const availableCredits = (await db.getCredits(userId)) - reservedCredits;
    if (availableCredits < creditsRequired) {
      throw new Error("余额不足，无法创建多任务。");
    }

    const requestId = `task_${crypto.randomUUID()}`;
    const task = await db.createGenerationTask({
      requestId,
      userId,
      modelId: data.modelKey,
      prompt: data.prompt,
      inputParams: {
        ...(data.inputParams ?? {}),
        queueVersion: "userQueue",
        shuntuTestScope: REAL_GENERATION_TEST_SCOPE,
      },
      creditsRequired,
    });

    return {
      taskId: task.id as string,
      requestId: task.request_id as string,
      status: task.status as "queued",
      prompt: task.prompt as string,
      modelId: task.model_id as string,
      creditsRequired: Number(task.credits_required ?? creditsRequired),
    };
  });

export const cancelMyQueuedGenerationTasks = createServerFn({ method: "POST" })
  .middleware([requireD1Auth])
  .handler(async ({ context }) => {
    const { userId } = context;
    const db = getBusinessDb(context);
    const canceledCount = await db.cancelUserQueuedGenerationTasks({ userId });
    return { canceledCount };
  });

export const cancelGenerationTask = createServerFn({ method: "POST" })
  .middleware([requireD1Auth])
  .inputValidator((d) => z.object({ taskId: z.string().uuid() }).parse(d))
  .handler(async ({ context, data }) => {
    const { userId } = context;
    const db = getBusinessDb(context);
    const task =
      (await db.cancelExpiredGenerationTask({
        taskId: data.taskId,
        userId,
      })) ??
      (await db.cancelQueuedGenerationTask({
        taskId: data.taskId,
        userId,
      }));
    if (!task) throw new Error("任务已开始、已完成、已取消，或不属于当前任务。");

    return {
      taskId: task.id as string,
      status: "canceled" as const,
    };
  });

async function cancelExpiredUserGenerationTasks(db: BusinessDatabase, userId: string) {
  const tasks = await db.listUserGenerationTasks({ userId, statuses: ["queued", "running"] });
  for (const task of tasks) {
    if (isCurrentGenerationTestTask(task) && isGenerationTaskExpired(task)) {
      await db.cancelExpiredGenerationTask({ taskId: task.id, userId });
    }
  }
}

type AdminPreviewFinalizeResult = {
  deductionStatus: string | null;
  historyId: string | null;
  credits: number | null;
  cost: number | null;
  finalizeMessage: string | null;
};

async function finalizeUserGenerationTaskOnce(
  db: BusinessDatabase,
  userId: string,
  taskId: string,
  imageUrl: string,
  resultPayload?: Record<string, JsonValue> | null,
): Promise<AdminPreviewFinalizeResult> {
  const row = await db.finalizeUserGenerationTaskOnce({
    taskId,
    userId,
    imageUrl,
    resultPayload: resultPayload ?? null,
  });
  if (!row?.success) {
    throw new Error(row?.message ?? "Finalize task failed");
  }
  if (row.deduction_status !== "charged" || !row.history_id) {
    throw new Error(row?.message ?? "Task finalized without charged deduction or history");
  }

  return {
    deductionStatus: (row.deduction_status ?? null) as string | null,
    historyId: (row.history_id ?? null) as string | null,
    credits: row.credits == null ? null : Number(row.credits),
    cost: row.cost == null ? null : Number(row.cost),
    finalizeMessage: (row.message ?? null) as string | null,
  };
}

async function readCompletedGenerationTask(db: BusinessDatabase, userId: string, taskId: string) {
  const task = await db.getUserGenerationTask({ taskId, userId });
  if (
    task?.status !== "succeeded" ||
    task.deduction_status !== "charged" ||
    !task.deduction_id ||
    !task.result_image_url
  )
    return null;
  return {
    taskId,
    status: "succeeded" as const,
    resultImageUrl: task.result_image_url,
    deductionStatus: task.deduction_status,
    historyId: task.deduction_id,
    errorMessage: null,
  };
}

async function archiveSuccessfulImageUrl(
  imageUrl: string,
  meta: {
    taskId: string;
    userId?: string | null;
    modelKey?: string | null;
    cloudflareEnv?: unknown;
  },
): Promise<string> {
  return archiveGeneratedImageToR2({
    imageUrl,
    taskId: meta.taskId,
    userId: meta.userId,
    modelKey: meta.modelKey,
    cloudflareEnv: meta.cloudflareEnv,
  });
}

function getCloudflareEnvFromServerContext(context: unknown): unknown {
  return getCloudflareEnvFromContext(context as Parameters<typeof getCloudflareEnvFromContext>[0]);
}

export const startGenerationTask = createServerFn({ method: "POST" })
  .middleware([requireD1Auth])
  .inputValidator((d) => z.object({ taskId: z.string().uuid() }).parse(d))
  .handler(async ({ context, data }) => {
    requireProductionConnectedGeneration(context);
    const { userId } = context;
    const db = getBusinessDb(context);
    const cloudflareEnv = getCloudflareEnvFromServerContext(context);
    await cancelExpiredUserGenerationTasks(db, userId);

    const runningCount = await db.countUserGenerationTasks({
      userId,
      statuses: ["running"],
      deductionStatus: "not_charged",
    });
    if (runningCount > 0) {
      throw new Error("已有任务正在生成，请等待当前任务完成。");
    }

    const intendedTask = await db.getUserGenerationTask({
      taskId: data.taskId,
      userId,
    });
    if (!intendedTask || !isCurrentGenerationTestTask(intendedTask)) {
      throw new Error("本测试入口仅可启动本轮新建任务，不处理历史任务。");
    }
    const now = new Date().toISOString();
    const task = await db.claimQueuedGenerationTask({
      taskId: data.taskId,
      userId,
      now,
    });
    if (!task) {
      throw new Error("任务已被处理、取消，或不属于当前任务。");
    }

    try {
      const runningCountAfterClaim = await db.countUserGenerationTasks({
        userId,
        statuses: ["running"],
        deductionStatus: "not_charged",
      });
      if (runningCountAfterClaim > 1) {
        await db.updateGenerationTaskLifecycle({
          taskId: task.id,
          userId,
          status: "queued",
          startedAt: null,
          now: new Date().toISOString(),
        });
        throw new Error("已有任务正在生成，请等待当前任务完成。");
      }

      const result = await submitAdminPreviewGenerationTask(task, db);
      const finishedAt = new Date().toISOString();

      if (result.status === "succeeded") {
        let finalImageUrl = result.resultImageUrl;
        try {
          finalImageUrl = await archiveSuccessfulImageUrl(result.resultImageUrl, {
            taskId: task.id as string,
            userId,
            modelKey: (task.model_id ?? null) as string | null,
            cloudflareEnv,
          });
          const finalizeResult = await finalizeUserGenerationTaskOnce(
            db,
            userId,
            task.id as string,
            finalImageUrl,
            result.resultPayload,
          );
          return {
            taskId: task.id as string,
            status: "succeeded" as const,
            startedAt: task.started_at as string,
            resultImageUrl: finalImageUrl,
            errorMessage: null as string | null,
            resultPayload: result.resultPayload,
            ...finalizeResult,
          };
        } catch (e) {
          const completed = await readCompletedGenerationTask(db, userId, task.id);
          if (completed) return completed;
          const message = safeGenerationFailure(e, "IMAGE_FINALIZATION_FAILED");
          await db.updateGenerationTaskLifecycle({
            taskId: task.id,
            userId,
            status: "failed",
            errorMessage: message,
            resultImageUrl: null,
            resultPayload: result.resultPayload,
            completedAt: finishedAt,
            now: finishedAt,
          });
          return {
            taskId: task.id as string,
            status: "failed" as const,
            startedAt: task.started_at as string,
            resultImageUrl: null as string | null,
            errorMessage: message,
            resultPayload: result.resultPayload,
          };
        }
      }

      await db.updateGenerationTaskLifecycle({
        taskId: task.id,
        userId,
        status: "running",
        resultPayload: result.resultPayload,
        now: finishedAt,
      });
      return {
        taskId: task.id as string,
        status: "running" as const,
        startedAt: task.started_at as string,
        resultImageUrl: null as string | null,
        errorMessage: null as string | null,
        resultPayload: result.resultPayload,
      };
    } catch (e) {
      const completed = await readCompletedGenerationTask(db, userId, task.id);
      if (completed) return completed;
      if (isGenerationSubmissionUnconfirmed(e)) {
        // A timeout or lost connection cannot establish that the provider did not
        // execute the paid request. Keep the task reserved for confirmation.
        await db.updateGenerationTaskLifecycle({
          taskId: task.id,
          userId,
          errorCode: "PROVIDER_RESULT_UNCONFIRMED",
          errorMessage: GENERATION_UNCONFIRMED_MESSAGE,
          now: new Date().toISOString(),
        });
        return {
          taskId: task.id as string,
          status: "unconfirmed" as const,
          resultImageUrl: null as string | null,
          errorMessage: GENERATION_UNCONFIRMED_MESSAGE,
        };
      }
      const message = safeGenerationFailure(e, "MODEL_SUBMISSION_FAILED");
      const failedAt = new Date().toISOString();
      await db.updateGenerationTaskLifecycle({
        taskId: task.id,
        userId,
        status: "failed",
        errorMessage: message,
        completedAt: failedAt,
        now: failedAt,
      });
      return {
        taskId: task.id as string,
        status: "failed" as const,
        startedAt: task.started_at as string,
        resultImageUrl: null as string | null,
        errorMessage: message,
        resultPayload: null as Record<string, JsonValue> | null,
      };
    }
  });

export const pollGenerationTask = createServerFn({ method: "POST" })
  .middleware([requireD1Auth])
  .inputValidator((d) => z.object({ taskId: z.string().uuid() }).parse(d))
  .handler(async ({ context, data }) => {
    requireProductionConnectedGeneration(context);
    const { userId } = context;
    const db = getBusinessDb(context);
    const cloudflareEnv = getCloudflareEnvFromServerContext(context);

    let task = await db.getUserGenerationTask({
      taskId: data.taskId,
      userId,
    });
    if (!task) throw new Error("任务不存在，或不属于当前任务。");
    if (!isCurrentGenerationTestTask(task)) throw new Error("本测试入口不处理历史任务。");
    if (isGenerationTaskExpired(task)) {
      await db.cancelExpiredGenerationTask({ taskId: task.id, userId });
      task = await db.getUserGenerationTask({ taskId: task.id, userId });
      if (!task) throw new Error("任务不存在，或不属于当前任务。");
    }
    if (task.status !== "running") {
      const finalized =
        task.status === "succeeded" && task.deduction_status === "charged" && !!task.deduction_id;
      let resultImageUrl = (task.result_image_url ?? null) as string | null;
      if (finalized && resultImageUrl && !resultImageUrl.startsWith("https://img.shuntu.cc/")) {
        const originalImageUrl = resultImageUrl;
        try {
          resultImageUrl = await archiveSuccessfulImageUrl(originalImageUrl, {
            taskId: task.id as string,
            userId,
            modelKey: (task.model_id ?? null) as string | null,
            cloudflareEnv,
          });
          if (resultImageUrl !== originalImageUrl) {
            await db.updateGenerationTaskLifecycle({
              taskId: task.id,
              userId,
              resultImageUrl,
            });
          }
        } catch (e) {
          if (isProductionConnectedGeneration()) {
            return {
              taskId: task.id as string,
              status: "failed" as const,
              resultImageUrl: null as string | null,
              errorMessage: "IMAGE_ARCHIVE_UNVERIFIED",
              resultPayload: null,
              deductionStatus: (task.deduction_status ?? null) as string | null,
              historyId: (task.deduction_id ?? null) as string | null,
            };
          }
          console.warn("[pollGenerationTask] archived completed task image failed", e);
          resultImageUrl = originalImageUrl;
        }
      }
      return {
        taskId: task.id as string,
        status: finalized
          ? ("succeeded" as const)
          : task.status === "succeeded"
            ? ("failed" as const)
            : (task.status as "failed" | "queued" | "canceled"),
        resultImageUrl,
        errorMessage: finalized
          ? ((task.error_message ?? null) as string | null)
          : task.status === "succeeded"
            ? "Task completed without charged deduction or history"
            : ((task.error_message ?? null) as string | null),
        errorCode: (task.error_code ?? null) as string | null,
        resultPayload: task.result_payload ?? null,
        deductionStatus: (task.deduction_status ?? null) as string | null,
        historyId: (task.deduction_id ?? null) as string | null,
      };
    }

    const taskResultPayload = asRecord(task.result_payload);
    const providerTaskId = taskResultPayload.providerTaskId;
    if (!providerTaskId) {
      const unconfirmed = isGenerationConfirmationOverdue(task.started_at);
      return {
        taskId: task.id as string,
        status: unconfirmed ? ("unconfirmed" as const) : ("running" as const),
        resultImageUrl: null as string | null,
        errorMessage: unconfirmed ? GENERATION_UNCONFIRMED_MESSAGE : null,
        resultPayload: task.result_payload ?? null,
      };
    }

    const pollResult = await pollAdminPreviewProviderTask(
      db,
      String(providerTaskId),
      (task.model_id ?? null) as string | null,
    );
    const now = new Date().toISOString();
    if (pollResult.status === "succeeded") {
      const resultPayload = {
        ...taskResultPayload,
        ...pollResult.resultPayload,
        providerStatus: "succeeded",
      };
      let finalImageUrl = pollResult.resultImageUrl;
      try {
        finalImageUrl = await archiveSuccessfulImageUrl(pollResult.resultImageUrl, {
          taskId: task.id as string,
          userId,
          modelKey: (task.model_id ?? null) as string | null,
          cloudflareEnv,
        });
        const finalizeResult = await finalizeUserGenerationTaskOnce(
          db,
          userId,
          task.id as string,
          finalImageUrl,
          resultPayload,
        );
        return {
          taskId: task.id as string,
          status: "succeeded" as const,
          resultImageUrl: finalImageUrl,
          errorMessage: null as string | null,
          resultPayload,
          ...finalizeResult,
        };
      } catch (e) {
        const completed = await readCompletedGenerationTask(db, userId, task.id);
        if (completed) return completed;
        const message = safeGenerationFailure(e, "IMAGE_FINALIZATION_FAILED");
        await db.updateGenerationTaskLifecycle({
          taskId: task.id,
          userId,
          status: "failed",
          errorMessage: message,
          resultPayload,
          completedAt: now,
          now,
        });
        return {
          taskId: task.id as string,
          status: "failed" as const,
          resultImageUrl: null as string | null,
          errorMessage: message,
          resultPayload,
        };
      }
    }

    if (pollResult.status === "failed") {
      const resultPayload = {
        ...taskResultPayload,
        ...pollResult.resultPayload,
        providerStatus: "failed",
      };
      await db.updateGenerationTaskLifecycle({
        taskId: task.id,
        userId,
        status: "failed",
        errorMessage: pollResult.errorMessage,
        resultPayload,
        completedAt: now,
        now,
      });
      return {
        taskId: task.id as string,
        status: "failed" as const,
        resultImageUrl: null as string | null,
        errorMessage: pollResult.errorMessage,
        resultPayload,
      };
    }

    return {
      taskId: task.id as string,
      status: "running" as const,
      resultImageUrl: null as string | null,
      errorMessage: null as string | null,
      resultPayload: {
        ...taskResultPayload,
        ...pollResult.resultPayload,
        providerStatus: "running",
      },
    };
  });

async function submitAdminPreviewGenerationTask(
  task: GenerationTask,
  db: BusinessDatabase,
): Promise<
  | {
      status: "succeeded";
      resultImageUrl: string;
      resultPayload: Record<string, JsonValue>;
    }
  | {
      status: "running";
      resultImageUrl: null;
      resultPayload: Record<string, JsonValue>;
    }
> {
  const inputParams = (task.input_params ?? {}) as Record<string, JsonValue>;
  const { base_url } = await loadGlobalConfig(db);
  const model = await getBusinessModel(db, String(task.model_id), true);
  if (!model) throw new Error("模型不存在或已不可用。");
  if (model.is_enabled === false) throw new Error("模型不存在或已不可用。");
  if (isProductionConnectedGeneration()) {
    const reservedCost = Number(task.credits_required);
    if (!Number.isFinite(reservedCost) || reservedCost < 0 || Number(model.cost) !== reservedCost) {
      throw new Error("MODEL_PRICE_CHANGED_BEFORE_SUBMISSION");
    }
    if (Number(await db.getCredits(task.user_id)) < reservedCost) {
      throw new Error("INSUFFICIENT_CREDITS_BEFORE_SUBMISSION");
    }
  }
  if (!model.api_url && model.model_key !== FOXAPI_BACKUP_MODEL_KEY)
    if (!isConfiguredBananaModel(model)) throw new Error("该模型尚未配置 API 接口地址。");

  const targetKey =
    model.model_key === FOXAPI_BACKUP_MODEL_KEY ? "" : getConfiguredModelApiKey(model);
  const pureApiKey = String(targetKey)
    .replace(/Bearer\s+/i, "")
    .trim();
  if (!pureApiKey && model.model_key !== FOXAPI_BACKUP_MODEL_KEY)
    throw new Error("该模型或全局接口设置尚未配置 API Key。");

  const isGptImagePro = model.model_key === GPT_IMAGE_PRO_MODEL_KEY;
  const isBanana = isConfiguredBananaModel(model);
  const submitUrl =
    model.model_key === FOXAPI_BACKUP_MODEL_KEY
      ? ""
      : isGptImagePro
        ? GPT_IMAGE_PRO_VBL_GENERATIONS_URL
        : isBanana
          ? getBananaProviderUrl(model)
          : resolveUrl(base_url, model.api_url!);
  const prompt = String(task.prompt ?? "").trim();
  if (!prompt) throw new Error("任务提示词为空。");

  const aspectRatio = String(inputParams.aspectRatio ?? "1:1");
  const sizeValue = String(inputParams.size ?? "1K");
  const referenceImages = Array.isArray(inputParams.referenceImages)
    ? inputParams.referenceImages
    : [];
  const gptImageProReferenceImages = isGptImagePro
    ? referenceImages.filter(
        (value): value is string =>
          typeof value === "string" && /^(https?:|data:image\/)/i.test(value),
      )
    : [];
  if (model.model_key === FOXAPI_BACKUP_MODEL_KEY) {
    const httpRefs = referenceImages.filter(
      (u): u is string => typeof u === "string" && /^https?:\/\//i.test(u),
    );
    const result =
      httpRefs.length === 0
        ? await submitFoxApiImageGenerationTask({ prompt })
        : await submitFoxApiImageEdit({ prompt, imageUrl: httpRefs[0] });
    if (!result.ok) throw new Error(result.message);
    return {
      status: "running",
      resultImageUrl: null,
      resultPayload: {
        providerTaskId: result.taskId,
        providerStatus: "submitted",
        provider: "foxapi",
        requestFormat: "async_id",
        requestId: task.request_id,
      },
    };
  }

  const httpReferenceImages = referenceImages.filter(
    (u): u is string => typeof u === "string" && /^https?:\/\//i.test(u),
  );
  const bananaReferenceImages = isBanana
    ? await Promise.all(httpReferenceImages.map(fetchReferenceImageInlineData))
    : [];
  if (model.model_key === GPT_IMAGE_2_BACKUP_MODEL_KEY && httpReferenceImages.length > 0) {
    const result = await submitGptImage2BackupEdit({
      model,
      prompt,
      aspectRatio,
      resolution: sizeValue,
      referenceImages: httpReferenceImages,
      pureApiKey,
      baseUrl: base_url,
    });
    return {
      status: "succeeded",
      resultImageUrl: result.imageUrl,
      resultPayload: {
        requestFormat: "sync_url",
        providerStatus: "succeeded",
        requestId: task.request_id,
        upstreamCode: result.upstreamCode as JsonValue,
        mode: "edit",
      },
    };
  }
  if (isGptImagePro && gptImageProReferenceImages.length > 0) {
    const result = await submitGptImageProEdit({
      model,
      prompt,
      aspectRatio,
      resolution: sizeValue,
      referenceImages: gptImageProReferenceImages,
      pureApiKey,
    });
    return {
      status: "succeeded",
      resultImageUrl: result.imageUrl,
      resultPayload: {
        requestFormat: "sync_url",
        providerStatus: "succeeded",
        requestId: task.request_id,
        upstreamCode: result.upstreamCode as JsonValue,
        mode: "edit",
      },
    };
  }

  const requestFormat = isBanana ? "sync_url" : model.request_format || "async_id";
  const body = isBanana
    ? buildBananaProviderPayload({
        model,
        prompt,
        referenceImages: bananaReferenceImages,
        aspectRatio,
        resolution: sizeValue,
      })
    : buildAdminPreviewUpstreamBody({
        model,
        prompt,
        aspectRatio,
        size: sizeValue,
        referenceImages,
      });

  const res = await fetchWithRetry(submitUrl, {
    method: "POST",
    headers: buildModelUpstreamHeaders(pureApiKey, isBanana),
    body: JSON.stringify(body),
  });
  const text = await res.text();
  const json = parseUpstreamResponse(text) as Record<string, JsonValue> | null;
  if (!res.ok)
    throw new Error(isBanana ? bananaUpstreamError(res.status) : friendlyUpstreamError(res.status));
  if (Number(json?.code) >= 400) {
    const status = Number(json?.code) || 500;
    throw new Error(isBanana ? bananaUpstreamError(status) : friendlyUpstreamError(status));
  }

  if (requestFormat === "sync_url") {
    const imageUrl = extractImageUrl(json ?? text);
    if (!imageUrl) throw new Error(friendlyUpstreamError(502));
    return {
      status: "succeeded",
      resultImageUrl: imageUrl,
      resultPayload: {
        requestFormat,
        providerStatus: "succeeded",
        requestId: task.request_id,
        upstreamCode: Number.isFinite(Number(json?.code)) ? Number(json?.code) : null,
      },
    };
  }

  const providerTaskId =
    asRecord(json?.data).id ??
    json?.id ??
    json?.task_id ??
    (typeof json?.data === "string" ? json.data : null);
  if (
    !providerTaskId ||
    (isProductionConnectedGeneration() &&
      (typeof providerTaskId !== "string" || !/^[A-Za-z0-9_-]{1,128}$/.test(providerTaskId)))
  ) {
    throw new Error(friendlyUpstreamError(502));
  }
  return {
    status: "running",
    resultImageUrl: null,
    resultPayload: {
      providerTaskId,
      providerStatus: "submitted",
      requestFormat: "async_id",
      requestId: task.request_id,
      upstreamCode: Number.isFinite(Number(json?.code)) ? Number(json?.code) : null,
    },
  };
}

function firstConfiguredHttpUrl(value: unknown, fallback: string): string {
  if (typeof value !== "string") return fallback;
  const match = value.match(/https?:\/\/[^\s)\]'"<>]+/i);
  return (match?.[0] ?? fallback).replace(/[。.,]+$/u, "");
}

function imageFilename(index: number, contentType: string): string {
  const normalized = contentType.toLowerCase();
  const extension =
    normalized.includes("jpeg") || normalized.includes("jpg")
      ? "jpg"
      : normalized.includes("webp")
        ? "webp"
        : "png";
  return `reference-${index + 1}.${extension}`;
}

function resolveGptImage2BackupSize(aspectRatio?: string, resolution?: string): string {
  const ratio = String(aspectRatio ?? "").trim();
  const normalizedResolution = String(resolution ?? "1K")
    .trim()
    .toUpperCase();
  const sizeMaps: Record<string, Record<string, string>> = {
    "1K": {
      "1:1": "1024x1024",
      "3:4": "1024x1536",
      "4:3": "1536x1024",
      "9:16": "1024x1536",
      "16:9": "1536x1024",
      "2:3": "1024x1536",
      "3:2": "1536x1024",
    },
    "2K": {
      "1:1": "2048x2048",
      "3:4": "1664x2496",
      "4:3": "2496x1664",
      "9:16": "1440x2560",
      "16:9": "2560x1440",
      "2:3": "1664x2496",
      "3:2": "2496x1664",
    },
    "4K": {
      "1:1": "4096x4096",
      "3:4": "3072x4096",
      "4:3": "4096x3072",
      "9:16": "2224x3712",
      "16:9": "3712x2224",
      "2:3": "2224x3712",
      "3:2": "3712x2224",
    },
  };
  const fallbackByResolution: Record<string, string> = {
    "1K": "1024x1024",
    "2K": "2048x2048",
    "4K": "4096x4096",
  };
  const map = sizeMaps[normalizedResolution] ?? sizeMaps["1K"];
  return map[ratio] ?? fallbackByResolution[normalizedResolution] ?? fallbackByResolution["1K"];
}

async function fetchReferenceImageBlob(
  imageUrl: string,
  index: number,
): Promise<{ blob: Blob; filename: string }> {
  try {
    const response = await fetch(imageUrl, {
      headers: { accept: "image/avif,image/webp,image/apng,image/*,*/*;q=0.8" },
      redirect: "follow",
    });
    if (!response.ok) throw new Error("reference image fetch failed");
    const contentType =
      response.headers.get("content-type")?.split(";")[0]?.trim().toLowerCase() ?? "";
    if (!contentType.startsWith("image/")) throw new Error("reference image content-type invalid");
    const blob = await response.blob();
    if (!blob.size) throw new Error("reference image empty");
    return { blob, filename: imageFilename(index, contentType) };
  } catch {
    throw new Error("参考图读取失败，请更换图片后重试");
  }
}

async function fetchReferenceImageInlineData(
  imageUrl: string,
): Promise<{ mimeType: string; data: string }> {
  const { blob } = await fetchReferenceImageBlob(imageUrl, 0);
  const mimeType = blob.type.toLowerCase().startsWith("image/") ? blob.type : "image/png";
  const bytes = new Uint8Array(await blob.arrayBuffer());
  let data = "";
  const chunkSize = 0x8000;
  for (let offset = 0; offset < bytes.length; offset += chunkSize) {
    data += String.fromCharCode(...bytes.subarray(offset, offset + chunkSize));
  }
  return { mimeType, data: btoa(data) };
}

async function submitGptImage2BackupEdit(params: {
  model: ModelConfig;
  prompt: string;
  aspectRatio?: string;
  resolution?: string;
  referenceImages: string[];
  pureApiKey: string;
  baseUrl: string;
}): Promise<{ imageUrl: string; upstreamCode: unknown }> {
  const extra = sanitizeUpstreamExtraParams(params.model?.extra_params) as Record<string, unknown>;
  const editUrl = firstConfiguredHttpUrl(extra.edit_api_url, GPT_IMAGE_2_BACKUP_EDIT_URL);
  const form = new FormData();
  form.append("model", String(extra.model ?? "gpt-image-2"));
  form.append("prompt", params.prompt);
  form.append("size", resolveGptImage2BackupSize(params.aspectRatio, params.resolution));
  form.append("quality", String(extra.quality ?? "standard"));
  form.append("n", String(extra.n ?? 1));
  form.append("response_format", String(extra.response_format ?? "url"));

  const imageField = params.referenceImages.length === 1 ? "image" : "image[]";
  const images = await Promise.all(params.referenceImages.map(fetchReferenceImageBlob));
  for (const image of images) {
    form.append(imageField, image.blob, image.filename);
  }

  const response = await fetchWithRetry(resolveUrl(params.baseUrl, editUrl), {
    method: "POST",
    headers: { Authorization: `Bearer ${params.pureApiKey}` },
    body: form,
  });
  const text = await response.text();
  const json = parseUpstreamResponse(text) as Record<string, JsonValue> | null;
  if (!response.ok) throw new Error(friendlyUpstreamError(response.status));
  if (Number(json?.code) >= 400) throw new Error(friendlyUpstreamError(Number(json?.code) || 500));
  const imageUrl = extractImageUrl(json ?? text);
  if (!imageUrl) throw new Error(friendlyUpstreamError(502));
  return {
    imageUrl,
    upstreamCode: Number.isFinite(Number(json?.code)) ? Number(json?.code) : null,
  };
}

async function submitGptImageProEdit(params: {
  model: ModelConfig;
  prompt: string;
  aspectRatio?: string;
  resolution?: string;
  referenceImages: string[];
  pureApiKey: string;
}): Promise<{ imageUrl: string; upstreamCode: unknown }> {
  const payload = buildGptImageProProviderPayload({
    prompt: params.prompt,
    aspectRatio: params.aspectRatio,
    resolution: params.resolution,
    providerOptions: sanitizeUpstreamExtraParams(params.model?.extra_params),
  });
  validateGptImageProProviderPayload(payload, params.referenceImages.length);

  const form = new FormData();
  form.append("model", payload.model);
  form.append("prompt", payload.prompt);
  form.append("size", payload.size);
  form.append("quality", payload.quality);
  form.append("n", String(payload.n));
  form.append("response_format", payload.response_format);
  form.append("output_format", payload.output_format);

  const imageField = params.referenceImages.length === 1 ? "image" : "image[]";
  const images = await Promise.all(params.referenceImages.map(fetchReferenceImageBlob));
  for (const image of images) form.append(imageField, image.blob, image.filename);

  console.info("[gpt-image-pro] provider request", {
    route: "/v1/images/edits",
    model: payload.model,
    quality: payload.quality,
    size: payload.size,
    referenceImageCount: images.length,
  });
  const response = await fetchWithRetry(GPT_IMAGE_PRO_VBL_EDITS_URL, {
    method: "POST",
    headers: { Authorization: `Bearer ${params.pureApiKey}` },
    body: form,
  });
  const text = await response.text();
  const json = parseUpstreamResponse(text) as Record<string, JsonValue> | null;
  if (!response.ok) throw new Error(friendlyUpstreamError(response.status));
  if (Number(json?.code) >= 400) throw new Error(friendlyUpstreamError(Number(json?.code) || 500));
  const imageUrl = extractImageUrl(json ?? text);
  if (!imageUrl) throw new Error(friendlyUpstreamError(502));
  return {
    imageUrl,
    upstreamCode: Number.isFinite(Number(json?.code)) ? Number(json?.code) : null,
  };
}

function buildAdminPreviewUpstreamBody(params: {
  model: ModelConfig;
  prompt: string;
  aspectRatio: string;
  size: string;
  referenceImages: unknown[];
}): Record<string, JsonValue> {
  if (params.model?.model_key === GPT_IMAGE_PRO_MODEL_KEY) {
    return buildGptImageProProviderPayload({
      prompt: params.prompt,
      aspectRatio: params.aspectRatio,
      resolution: params.size,
      providerOptions: sanitizeUpstreamExtraParams(params.model?.extra_params),
    });
  }
  const promptKey = params.model?.prompt_key || "prompt";
  const modelKey = params.model?.model_key;
  const size = VALID_SIZES.has(params.aspectRatio) ? params.aspectRatio : "auto";
  const textOnlyModels = new Set(["wan26", "gpt_image_2_backup"]);
  const httpRefs = textOnlyModels.has(modelKey)
    ? []
    : params.referenceImages.filter(
        (u): u is string => typeof u === "string" && /^https?:\/\//i.test(u),
      );
  const urlToken = "__LOVABLE_URLS_ARRAY__";
  const wanSizeMap: Record<string, string> = {
    "1:1": "1280*1280",
    "3:4": "1104*1472",
    "4:3": "1472*1104",
    "9:16": "960*1696",
    "16:9": "1696*960",
  };
  const wanSize = wanSizeMap[params.aspectRatio] ?? "1280*1280";
  const grokAllowed = new Set(["2:3", "3:2", "1:1", "16:9", "9:16"]);
  const grokFallback: Record<string, string> = {
    "3:4": "2:3",
    "4:3": "3:2",
    "4:5": "2:3",
    "5:4": "3:2",
    "9:21": "9:16",
    "21:9": "16:9",
    "1:2": "9:16",
    "2:1": "16:9",
    "1:3": "9:16",
    "3:1": "16:9",
    auto: "1:1",
  };
  const grokAspect = grokAllowed.has(params.aspectRatio)
    ? params.aspectRatio
    : (grokFallback[params.aspectRatio] ?? "1:1");
  const substitute = (v: JsonValue): JsonValue => {
    if (typeof v === "string") {
      const trimmed = v.trim();
      if (/^\{\{\s*urls\s*\}\}$/.test(trimmed)) return urlToken;
      return v
        .replace(/\{\{\s*wan_size\s*\}\}/g, wanSize)
        .replace(/\{\{\s*grok_aspect\s*\}\}/g, grokAspect)
        .replace(/\{\{\s*size\s*\}\}/g, params.size)
        .replace(/\{\{\s*aspect\s*\}\}/g, size)
        .replace(/\{\{\s*prompt\s*\}\}/g, params.prompt);
    }
    if (Array.isArray(v)) return v.map(substitute);
    if (v && typeof v === "object") {
      const o: Record<string, JsonValue> = {};
      for (const k of Object.keys(v)) o[k] = substitute(v[k]);
      return o;
    }
    return v;
  };
  const extra = substitute(sanitizeUpstreamExtraParams(params.model?.extra_params)) as Record<
    string,
    JsonValue
  >;
  let urlsHandledByExtra = false;
  for (const [key, val] of Object.entries(extra)) {
    if (val === urlToken) {
      if (httpRefs.length > 0) extra[key] = httpRefs;
      else delete extra[key];
      urlsHandledByExtra = true;
    }
  }
  if (modelKey === "grok_imagine" && httpRefs.length > 0) {
    delete extra.aspect_ratio;
  }
  const body: Record<string, JsonValue> = {
    [promptKey]: params.prompt,
    ...extra,
  };
  if (modelKey === GPT_IMAGE_2_BACKUP_MODEL_KEY) {
    body.size = resolveGptImage2BackupSize(params.aspectRatio, params.size);
    body.quality = String(extra.quality ?? "standard");
  }
  if (!urlsHandledByExtra && httpRefs.length > 0) {
    body.urls = httpRefs;
  }
  return body;
}

async function pollAdminPreviewProviderTask(
  db: BusinessDatabase,
  providerTaskId: string,
  modelKey?: string | null,
): Promise<
  | {
      status: "running";
      resultImageUrl: null;
      errorMessage: null;
      resultPayload: Record<string, JsonValue>;
    }
  | {
      status: "succeeded";
      resultImageUrl: string;
      errorMessage: null;
      resultPayload: Record<string, JsonValue>;
    }
  | {
      status: "failed";
      resultImageUrl: null;
      errorMessage: string;
      resultPayload: Record<string, JsonValue>;
    }
> {
  if (modelKey === FOXAPI_BACKUP_MODEL_KEY) {
    const result = await pollFoxApiTask(providerTaskId);
    const resultPayload = {
      providerTaskId,
      provider: "foxapi",
      providerStatus: result.providerStatus ?? result.status,
      message: result.message,
    };
    if (result.status === "succeeded") {
      return {
        status: "succeeded",
        resultImageUrl: result.imageUrl,
        errorMessage: null,
        resultPayload,
      };
    }
    if (result.status === "failed") {
      return {
        status: "failed",
        resultImageUrl: null,
        errorMessage: result.message,
        resultPayload,
      };
    }
    return {
      status: "running",
      resultImageUrl: null,
      errorMessage: null,
      resultPayload,
    };
  }

  const { global_api_key } = await loadGlobalConfig(db);
  const pureApiKey = normalizeUpstreamApiKey(global_api_key);
  if (!pureApiKey) throw new Error("尚未配置全局 API Key，请联系管理员");

  const detailUrl = `https://api.wuyinkeji.com/api/async/detail?id=${encodeURIComponent(providerTaskId)}`;
  const res = await fetchWithRetry(detailUrl, {
    method: "GET",
    headers: buildUpstreamHeaders(pureApiKey),
  });
  const text = await res.text();
  const json = parseUpstreamResponse(text) as Record<string, JsonValue> | null;
  const code = Number(json?.code);
  const taskStatus = Number.isFinite(Number(asRecord(json?.data).status))
    ? Number(asRecord(json?.data).status)
    : null;
  const rawMsg = (
    isProductionConnectedGeneration()
      ? null
      : (asRecord(json?.data).message ?? json?.msg ?? json?.message ?? null)
  ) as string | null;
  const resultPayload = {
    providerTaskId,
    code: Number.isFinite(code) ? code : null,
    taskStatus,
    message: rawMsg,
  };

  if (!res.ok) {
    return {
      status: "running",
      resultImageUrl: null,
      errorMessage: null,
      resultPayload: { ...resultPayload, httpStatus: res.status },
    };
  }
  if (code >= 400) {
    console.error("[generation-task] upstream detail code", {
      stage: "detail",
      modelKey,
      providerTaskId,
      upstreamCode: code,
      code: Number.isFinite(Number(json?.code)) ? Number(json?.code) : null,
      message: rawMsg,
    });
    return {
      status: "failed",
      resultImageUrl: null,
      errorMessage: friendlyUpstreamError(code),
      resultPayload,
    };
  }
  if (taskStatus === 3) {
    console.error("[generation-task] upstream detail failed", {
      stage: "detail",
      modelKey,
      providerTaskId,
      upstreamCode: Number.isFinite(code) ? code : null,
      code: Number.isFinite(Number(json?.code)) ? Number(json?.code) : null,
      message: rawMsg,
    });
    return {
      status: "failed",
      resultImageUrl: null,
      errorMessage: rawMsg || "任务被拒绝",
      resultPayload,
    };
  }
  if (taskStatus === 2) {
    const url = extractImageUrl(json?.data) ?? extractImageUrl(json);
    if (url)
      return {
        status: "succeeded",
        resultImageUrl: url,
        errorMessage: null,
        resultPayload,
      };
    return {
      status: "running",
      resultImageUrl: null,
      errorMessage: null,
      resultPayload: { ...resultPayload, message: rawMsg ?? "成功但URL未就绪" },
    };
  }
  return {
    status: "running",
    resultImageUrl: null,
    errorMessage: null,
    resultPayload,
  };
}

// --- NEW: Dynamic upstream image generation (per-model API routing) ---
function extractImageUrl(payload: unknown): string | null {
  const read = (value: unknown, ...path: (string | number)[]): unknown => {
    for (const key of path) {
      if (value == null) return undefined;
      value = (Object(value) as Record<string | number, unknown>)[key];
    }
    return value;
  };
  if (!payload) return null;
  const bananaImage = extractBananaImageData(payload);
  if (bananaImage) return bananaImage;
  if (typeof payload === "string" && /^https?:\/\//i.test(payload)) return payload;
  // OpenAI style: { data: [{ url, b64_json }] }
  const d0 = read(payload, "data", 0);
  if (read(d0, "url")) return read(d0, "url") as string;
  if (read(d0, "b64_json")) return `data:image/png;base64,${read(d0, "b64_json")}`;
  // Common variants, including wuyinkeji async detail payloads.
  const candidates = [
    read(payload, "url"),
    read(payload, "image_url"),
    read(payload, "image"),
    read(payload, "output"),
    read(payload, "result"),
    read(payload, "message"),
    read(payload, "data"),
    read(payload, "output", 0),
    read(payload, "images", 0, "url"),
    read(payload, "images", 0),
    read(payload, "result", "url"),
    read(payload, "result", "image"),
    read(payload, "result", "images", 0, "url"),
    read(payload, "result", "images", 0),
    read(payload, "data", "url"),
    read(payload, "data", "image_url"),
    read(payload, "data", "image"),
    read(payload, "data", "output"),
    read(payload, "data", "result"),
    read(payload, "data", "message"),
    read(payload, "data", "output", 0),
    read(payload, "data", "images", 0, "url"),
    read(payload, "data", "images", 0),
    read(payload, "data", "result", "url"),
    read(payload, "data", "result", "image"),
    read(payload, "data", "result", "images", 0, "url"),
    read(payload, "data", "result", "images", 0),
    read(payload, "data", "urls", 0),
    read(payload, "urls", 0),
  ];
  for (const c of candidates) {
    if (typeof c === "string" && /^https?:\/\//i.test(c)) return c;
  }
  // Deep scan for any http(s) url string within payload
  try {
    const seen = new Set<unknown>();
    const stack: unknown[] = [payload];
    while (stack.length) {
      const v = stack.pop();
      if (!v || seen.has(v)) continue;
      if (typeof v === "string") {
        const embedded = v.match(
          /https?:\/\/[^\s"'<>\\]+(?:png|jpe?g|webp|gif|bmp)(?:\?[^\s"'<>\\]*)?/i,
        );
        if (embedded) return embedded[0];
        if (/^https?:\/\/\S+$/i.test(v)) return v;
        continue;
      }
      if (typeof v === "object") {
        seen.add(v);
        for (const k of Object.keys(v)) stack.push((v as Record<string, unknown>)[k]);
      }
    }
  } catch {
    /* ignore */
  }
  return null;
}

// Derive the async fetch_result endpoint from the configured submit URL.
// e.g. https://api.wuyinkeji.com/api/async/image_gpt -> https://api.wuyinkeji.com/api/async/fetch_result
function deriveFetchResultUrl(submitUrl: string): string {
  try {
    const u = new URL(submitUrl);
    const parts = u.pathname.split("/").filter(Boolean);
    if (parts.length > 0) parts[parts.length - 1] = "fetch_result";
    else parts.push("fetch_result");
    u.pathname = "/" + parts.join("/");
    u.search = "";
    return u.toString();
  } catch {
    return submitUrl.replace(/\/[^/]*$/, "/fetch_result");
  }
}

// Only read-only requests may retry; paid submissions are never automatically repeated.
async function fetchWithRetry(
  url: string,
  init: RequestInit,
  opts?: { retries?: number; backoffMs?: number },
): Promise<Response> {
  const retries = ["GET", "HEAD"].includes((init.method ?? "GET").toUpperCase())
    ? (opts?.retries ?? 1)
    : 0;
  const backoffMs = opts?.backoffMs ?? 800;
  const requestTimeoutMs = ["GET", "HEAD"].includes((init.method ?? "GET").toUpperCase())
    ? 20_000
    : 240_000;
  let lastErr: unknown = null;
  for (let attempt = 0; attempt <= retries; attempt++) {
    try {
      const res = await fetch(url, {
        ...init,
        signal: init.signal ?? AbortSignal.timeout(requestTimeoutMs),
      });
      if ((res.status === 429 || res.status >= 500) && attempt < retries) {
        await new Promise((r) => setTimeout(r, backoffMs * (attempt + 1)));
        continue;
      }
      return res;
    } catch (e) {
      lastErr = e;
      if (attempt < retries) {
        await new Promise((r) => setTimeout(r, backoffMs * (attempt + 1)));
        continue;
      }
      throw e;
    }
  }
  if (lastErr) throw lastErr;
  throw new Error("upstream request failed");
}

// 生成对用户友好的统一上游错误文案，不暴露上游细节。
function friendlyUpstreamError(code: string | number): string {
  return `错误代码 ${code}，模型繁忙，请稍后再试`;
}

const VALID_SIZES = new Set([
  "auto",
  "1:1",
  "2:3",
  "16:9",
  "9:16",
  "4:3",
  "3:4",
  "21:9",
  "9:21",
  "1:3",
  "3:1",
  "1:2",
]);

// --- Global upstream config (Base URL + global API key) ---
async function loadGlobalConfig(
  db?: BusinessDatabase,
): Promise<{ base_url: string; global_api_key: string | null }> {
  const data = await (db ?? getBusinessDb(undefined)).getGlobalConfig();
  return {
    base_url: String((data?.base_url as string | undefined) || "https://api.wuyinkeji.com").replace(
      /\/+$/,
      "",
    ),
    global_api_key: getWorkerGlobalApiKey(),
  };
}

function getWorkerGlobalApiKey(): string | null {
  const globals = globalThis as typeof globalThis & {
    __SHUNTU_CLOUDFLARE_ENV__?: { WUYIN_API_KEY?: string };
  };
  const value =
    globals.__SHUNTU_CLOUDFLARE_ENV__?.WUYIN_API_KEY ??
    (typeof process !== "undefined" ? process.env?.WUYIN_API_KEY : undefined);
  if (typeof value !== "string" || !value.trim()) return null;
  return (
    value
      .trim()
      .replace(/^Bearer\s+/i, "")
      .trim() || null
  );
}

export const adminGetGlobalConfig = createServerFn({ method: "POST" })
  .middleware([requireD1Auth])
  .handler(async ({ context }) => {
    await assertAdmin(context.userId);
    const cfg = await loadGlobalConfig(getBusinessDb(context));
    return {
      base_url: cfg.base_url,
      api_key_configured: Boolean(cfg.global_api_key),
      api_key_source: cfg.global_api_key ? "server_only" : "missing",
    };
  });

export const adminUpdateGlobalConfig = createServerFn({ method: "POST" })
  .middleware([requireD1Auth])
  .inputValidator((d) =>
    z
      .object({
        base_url: z.string().url().max(500),
      })
      .parse(d),
  )
  .handler(async ({ data, context }) => {
    await assertAdmin(context.userId);
    const db = getD1ConfigDb(context);
    if (!db.updateGlobalConfig) throw new Error("D1 global config unavailable");
    await db.updateGlobalConfig({ base_url: data.base_url });
    return { ok: true };
  });

function resolveUrl(base: string, endpoint: string): string {
  if (/^https?:\/\//i.test(endpoint)) return endpoint;
  const path = endpoint.startsWith("/") ? endpoint : `/${endpoint}`;
  return `${base}${path}`;
}

function normalizeUpstreamApiKey(targetKey: unknown): string {
  const pureApiKey = String(targetKey ?? "")
    .replace(/Bearer\s+/i, "")
    .trim();
  return pureApiKey;
}

function buildUpstreamHeaders(pureApiKey: string): Record<string, string> {
  return {
    "Content-Type": "application/json",
    Authorization: pureApiKey,
  };
}

function appendApiKeyToUrl(apiUrl: string, pureApiKey: string): string {
  const cleanUrl = apiUrl.replace(/([?&])key=[^&]*&?/i, "$1").replace(/[?&]$/, "");
  const joinChar = cleanUrl.includes("?") ? "&" : "?";
  return `${cleanUrl}${joinChar}key=${pureApiKey}`;
}

function parseUpstreamJson(text: string): JsonValue | null {
  try {
    return JSON.parse(text);
  } catch {
    const cleaned = text
      .replace(/```json\s*/gi, "")
      .replace(/```/g, "")
      .trim();
    const start = cleaned.search(/[[{]/);
    const end = Math.max(cleaned.lastIndexOf("}"), cleaned.lastIndexOf("]"));
    if (start < 0 || end < start) return null;
    try {
      return JSON.parse(cleaned.slice(start, end + 1));
    } catch {
      try {
        return JSON.parse(
          cleaned
            .slice(start, end + 1)
            .replace(/,\s*}/g, "}")
            .replace(/,\s*]/g, "]")
            .split("")
            .filter((char) => char.charCodeAt(0) > 31 && char.charCodeAt(0) !== 127)
            .join(""),
        );
      } catch {
        return null;
      }
    }
  }
}

function parseUpstreamResponse(text: string): JsonValue | null {
  const parsed = parseUpstreamJson(text);
  const normalizeNested = (value: JsonValue): JsonValue => {
    if (typeof value === "string" && /^[[{]/.test(value.trim())) {
      const nested = parseUpstreamJson(value);
      return nested == null ? value : normalizeNested(nested);
    }
    if (Array.isArray(value)) return value.map(normalizeNested);
    if (value && typeof value === "object" && !Array.isArray(value)) {
      for (const key of Object.keys(value)) value[key] = normalizeNested(value[key]);
    }
    return value;
  };
  return normalizeNested(parsed);
}

// 提交生图任务：上游提交 + 立即扣费记账，**不在服务端循环轮询**。
// 同步模型（sync_url）直接返回 imageUrl；异步模型返回 taskId 由前端轮询 checkImageStatus。

export const generateImage = createServerFn({ method: "POST" })
  .middleware([requireD1Auth])
  .inputValidator((d) =>
    z
      .object({
        modelKey: z.string().min(1).max(64),
        prompt: z.string().min(1).max(4000),
        aspectRatio: z.string().min(1).max(16).default("1:1"),
        size: z.enum(["1K", "2K", "4K"]).default("1K"),
        referenceImages: z
          .array(z.string().url().or(z.string().startsWith("data:")))
          .max(5)
          .optional(),
        styleId: z.string().max(64).optional().or(z.literal("")),
      })
      .parse(d),
  )
  .handler(async ({ data, context }) => {
    rejectIsolatedExternalOperation(context);
    const { userId } = context;
    const db = getBusinessDb(context);
    const cloudflareEnv = getCloudflareEnvFromServerContext(context);

    // 服务端违规词二次校验，防止绕过前端
    const safety = checkPromptSafety(data.prompt);
    if (!safety.allowed) {
      console.warn("[generateImage] blocked by safety filter", {
        userId,
        category: safety.category,
        at: new Date().toISOString(),
      });
      throw new Error(SAFETY_SERVER_BLOCK_MESSAGE);
    }

    const { base_url } = await loadGlobalConfig(db);

    const model = await getBusinessModel(db, data.modelKey, true);
    if (!model) throw new Error("模型不存在");
    if (model.is_enabled === false) throw new Error("该模型已被管理员停用");
    if (!model.api_url && model.model_key !== FOXAPI_BACKUP_MODEL_KEY) {
      if (!isConfiguredBananaModel(model)) {
        throw new Error("该模型尚未配置 API 接口地址，请联系管理员");
      }
    }

    const currentCredits = await db.getCredits(userId);
    if (currentCredits < Number(model.cost)) {
      throw new Error("您的算力余额不足，请联系老板兑换充值卡密");
    }
    const failGeneration = (message: string) => ({
      success: false,
      imageUrl: null,
      taskId: null,
      cost: 0,
      credits: currentCredits,
      message,
    });

    // 风格模板已迁移为前端本地预设：客户端会自行把 promptSuffix 追加到 prompt 后再提交。
    // 这里直接使用客户端传入的 prompt，不再查询 style_templates 表。
    // styleId 字段仅作为可选元数据保留（兼容旧客户端），不参与提示词拼接。
    const finalPrompt = data.prompt.trim();

    const targetKey =
      model.model_key === FOXAPI_BACKUP_MODEL_KEY ? "" : getConfiguredModelApiKey(model);
    const pureApiKey = String(targetKey)
      .replace(/Bearer\s+/i, "")
      .trim();
    if (!pureApiKey && model.model_key !== FOXAPI_BACKUP_MODEL_KEY) {
      throw new Error("该模型或全局接口设置尚未配置 API Key，请联系管理员");
    }

    const isBanana = isConfiguredBananaModel(model);
    const headers = buildModelUpstreamHeaders(pureApiKey, isBanana);
    const isGptImagePro = model.model_key === GPT_IMAGE_PRO_MODEL_KEY;
    const submitUrl =
      model.model_key === FOXAPI_BACKUP_MODEL_KEY
        ? ""
        : isGptImagePro
          ? GPT_IMAGE_PRO_VBL_GENERATIONS_URL
          : isBanana
            ? getBananaProviderUrl(model)
            : resolveUrl(base_url, model.api_url || "");

    const size = VALID_SIZES.has(data.aspectRatio) ? data.aspectRatio : "auto";
    // 后端硬性限制：仅文生图模型不允许带参考图
    const TEXT_ONLY_MODELS = new Set(["wan26"]);
    const isTextOnly = TEXT_ONLY_MODELS.has(model.model_key);
    const httpRefs = isTextOnly
      ? []
      : (data.referenceImages ?? []).filter((u) => /^https?:\/\//i.test(u));
    const bananaReferenceImages = isBanana
      ? await Promise.all(httpRefs.map(fetchReferenceImageInlineData))
      : [];
    const gptImageProReferenceImages = isGptImagePro
      ? (data.referenceImages ?? []).filter((u) => /^(https?:|data:image\/)/i.test(u))
      : [];
    const promptKey = model.prompt_key || "prompt";
    const requestFormat = isBanana ? "sync_url" : model.request_format || "async_id";

    if (model.model_key === FOXAPI_BACKUP_MODEL_KEY) {
      const result =
        httpRefs.length === 0
          ? await submitFoxApiImageGenerationTask({ prompt: finalPrompt })
          : await submitFoxApiImageEdit({
              prompt: finalPrompt,
              imageUrl: httpRefs[0],
            });
      if (!result.ok) return failGeneration(result.message);
      return {
        success: true,
        imageUrl: null,
        taskId: result.taskId,
        cost: 0,
        credits: currentCredits,
        modelName: model.name,
      };
    }

    // 占位符：{{aspect}} / {{prompt}} 替换为字符串；{{urls}} 替换为整个参考图数组（用 __URLS__ 标记）
    const URLS_TOKEN = "__LOVABLE_URLS_ARRAY__";
    // Wan2.6 推荐分辨率（按宽高比映射）
    const WAN_SIZE_MAP: Record<string, string> = {
      "1:1": "1280*1280",
      "3:4": "1104*1472",
      "4:3": "1472*1104",
      "9:16": "960*1696",
      "16:9": "1696*960",
    };
    const wanSize = WAN_SIZE_MAP[data.aspectRatio] ?? "1280*1280";
    // grok_imagine 仅支持 2:3 / 3:2 / 1:1 / 16:9 / 9:16，其他比例需就近映射
    const GROK_ALLOWED = new Set(["2:3", "3:2", "1:1", "16:9", "9:16"]);
    const GROK_FALLBACK: Record<string, string> = {
      "3:4": "2:3",
      "4:3": "3:2",
      "4:5": "2:3",
      "5:4": "3:2",
      "9:21": "9:16",
      "21:9": "16:9",
      "1:2": "9:16",
      "2:1": "16:9",
      "1:3": "9:16",
      "3:1": "16:9",
      auto: "1:1",
    };
    const grokAspect = GROK_ALLOWED.has(data.aspectRatio)
      ? data.aspectRatio
      : (GROK_FALLBACK[data.aspectRatio] ?? "1:1");
    const rawExtra = sanitizeUpstreamExtraParams(model.extra_params);
    const substitute = (v: JsonValue): JsonValue => {
      if (typeof v === "string") {
        const trimmed = v.trim();
        // 整个字符串就是 {{urls}} → 直接替换为数组
        if (/^\{\{\s*urls\s*\}\}$/.test(trimmed)) return URLS_TOKEN;
        return v
          .replace(/\{\{\s*wan_size\s*\}\}/g, wanSize)
          .replace(/\{\{\s*grok_aspect\s*\}\}/g, grokAspect)
          .replace(/\{\{\s*size\s*\}\}/g, data.size)
          .replace(/\{\{\s*aspect\s*\}\}/g, size)
          .replace(/\{\{\s*prompt\s*\}\}/g, finalPrompt);
      }

      if (Array.isArray(v)) return v.map(substitute);
      if (v && typeof v === "object") {
        const o: Record<string, JsonValue> = {};
        for (const k of Object.keys(v)) o[k] = substitute(v[k]);
        return o;
      }
      return v;
    };
    const extra = substitute(rawExtra) as Record<string, unknown>;

    // 找到所有用了 {{urls}} 占位符的字段，把它们替换为真实数组
    let urlsHandledByExtra = false;
    for (const [k, val] of Object.entries(extra)) {
      if (val === URLS_TOKEN) {
        if (httpRefs.length > 0) extra[k] = httpRefs;
        else delete extra[k];
        urlsHandledByExtra = true;
      }
    }

    // grok_imagine：带参考图时 aspect_ratio 会被上游忽略，主动清掉以降低 400 风险
    if (model.model_key === "grok_imagine" && httpRefs.length > 0) {
      delete extra.aspect_ratio;
    }

    let body: Record<string, unknown> = {
      [promptKey]: finalPrompt,
      ...extra, // 每个模型自定义参数（如 size、image_weight、aspect_ratio 等）
    };
    // 没有显式用 {{urls}} 占位符的模型，默认把参考图放到 body.urls
    if (!urlsHandledByExtra && Array.isArray(httpRefs) && httpRefs.length > 0) {
      body.urls = httpRefs;
    }
    if (isGptImagePro) {
      body = buildGptImageProProviderPayload({
        prompt: finalPrompt,
        aspectRatio: data.aspectRatio,
        resolution: data.size,
        providerOptions: extra,
      });
      console.info("[gpt-image-pro] provider request", {
        route: "/v1/images/generations",
        model: body.model,
        quality: body.quality,
        size: body.size,
        referenceImageCount: gptImageProReferenceImages.length,
      });
    } else if (isBanana) {
      body = buildBananaProviderPayload({
        model,
        prompt: finalPrompt,
        referenceImages: bananaReferenceImages,
        aspectRatio: data.aspectRatio,
        resolution: data.size,
      });
    } else {
      console.log(
        "[generateImage] submit body →",
        JSON.stringify({ url: submitUrl, body }, null, 2),
      );
    }

    let imageUrl: string | null = null;
    let taskId: string | null = null;

    if (isGptImagePro && gptImageProReferenceImages.length > 0) {
      try {
        const result = await submitGptImageProEdit({
          model,
          prompt: finalPrompt,
          aspectRatio: data.aspectRatio,
          resolution: data.size,
          referenceImages: gptImageProReferenceImages,
          pureApiKey,
        });
        imageUrl = result.imageUrl;
      } catch (error) {
        console.error("[gpt-image-pro] edit request failed", error);
        return failGeneration(friendlyUpstreamError(502));
      }
    }

    if (imageUrl === null && requestFormat === "sync_url") {
      let res: Response;
      try {
        res = await fetchWithRetry(submitUrl, {
          method: "POST",
          headers,
          body: JSON.stringify(body),
        });
      } catch (e) {
        console.error("[generateImage] sync upstream network error", e);
        return failGeneration(friendlyUpstreamError(0));
      }
      const text = await res.text();
      const json = parseUpstreamResponse(text) as Record<string, JsonValue> | null;
      if (!res.ok) {
        console.error("[generateImage] sync upstream HTTP", res.status, text?.slice(0, 500));
        return failGeneration(
          isBanana ? bananaUpstreamError(res.status) : friendlyUpstreamError(res.status),
        );
      }
      if (Number(json?.code) >= 400) {
        console.error("[generateImage] sync upstream code", json?.code, json?.msg);
        const status = Number(json?.code) || 500;
        return failGeneration(
          isBanana ? bananaUpstreamError(status) : friendlyUpstreamError(status),
        );
      }
      imageUrl = extractImageUrl(json ?? text);
      if (!imageUrl) return failGeneration(friendlyUpstreamError(502));
    } else if (imageUrl === null) {
      try {
        const res = await fetchWithRetry(submitUrl, {
          method: "POST",
          headers,
          body: JSON.stringify(body),
        });
        const text = await res.text();
        const json = parseUpstreamResponse(text) as Record<string, JsonValue> | null;
        console.log("[generateImage] upstream response →", {
          status: res.status,
          ok: res.ok,
          body: text?.slice(0, 1000),
        });
        if (!res.ok) {
          console.error("[generateImage] async upstream HTTP", res.status, text?.slice(0, 500));
          return failGeneration(friendlyUpstreamError(res.status));
        }
        if (Number(json?.code) >= 400) {
          console.error("[generateImage] async upstream code", json?.code, json?.msg);
          return failGeneration(friendlyUpstreamError(Number(json?.code) || 500));
        }
        taskId = (asRecord(json?.data).id ??
          json?.id ??
          json?.task_id ??
          (typeof json?.data === "string" ? json.data : null)) as string | null;
        if (!taskId) {
          console.error("[generateImage] async no taskId", text?.slice(0, 500));
          return failGeneration(friendlyUpstreamError(502));
        }
      } catch (e) {
        console.error("[generateImage] async upstream network error", e);
        return failGeneration(friendlyUpstreamError(0));
      }
    }

    // 仅在已经成功拿到图片（sync 模型）时立即扣费并记账。
    // 异步模型在 checkImageStatus 拿到最终图片后再扣费，避免上游失败仍扣点。
    let safeCost = 0;
    let safeCredits = currentCredits;
    let syncHistoryId: string | null = null;
    if (imageUrl) {
      const charge = await db.consumeCreditsForGeneration({
        userId,
        modelKey: data.modelKey,
        prompt: data.prompt,
        idempotencyKey: `legacy-sync:${userId}:${data.modelKey}:${await stableTextHash(`${finalPrompt}\n${imageUrl}`)}`,
      });
      if (!charge.success) throw new Error(charge.message || "扣费失败");
      safeCost = Number(charge.cost ?? 0) || 0;
      safeCredits = Number(charge.credits ?? 0) || 0;
      syncHistoryId = charge.history_id;

      imageUrl = await archiveSuccessfulImageUrl(imageUrl, {
        taskId: `legacy_${crypto.randomUUID()}`,
        userId,
        modelKey: data.modelKey,
        cloudflareEnv,
      });
      await attachImageToConsumedHistory({
        db,
        userId,
        modelName: model.name,
        imageUrl,
        historyId: charge.history_id,
      });
    }

    return {
      success: true,
      imageUrl, // sync 模型直接返回，async 模型为 null
      taskId, // async 模型返回 taskId 供前端轮询
      historyId: syncHistoryId,
      cost: safeCost,
      credits: safeCredits,
      modelName: model.name,
    };
  });

// 前端主动轮询的任务状态查询。运行在浏览器侧，不受 Worker 单次请求超时限制。
export const checkImageStatus = createServerFn({ method: "POST" })
  .middleware([requireD1Auth])
  .inputValidator((d) =>
    z
      .object({
        taskId: z.string().min(1).max(128),
        modelName: z.string().max(128).optional(),
        modelKey: z.string().max(64).optional(),
        prompt: z.string().max(4000).optional(),
      })
      .parse(d),
  )
  .handler(async ({ data, context }) => {
    rejectIsolatedExternalOperation(context);
    const { userId } = context;
    const db = getBusinessDb(context);
    const cloudflareEnv = getCloudflareEnvFromServerContext(context);
    if (data.modelKey === FOXAPI_BACKUP_MODEL_KEY) {
      const result = await pollFoxApiTask(data.taskId);
      if (result.status === "running") {
        return {
          status: "pending" as const,
          reason: null as null,
          imageUrl: null as string | null,
          message: result.message,
          code: null as number | null,
          taskStatus: result.providerStatus,
          rawMsg: result.message,
          debug: null as null,
        };
      }
      if (result.status === "failed") {
        const message =
          result.message === "FoxAPI returned base64 result, not supported yet"
            ? "Backup model returned an unsupported result format. Please switch to another model."
            : result.message;
        return {
          status: "failed" as const,
          reason: "upstream" as const,
          imageUrl: null as string | null,
          message,
          code: null as number | null,
          taskStatus: result.providerStatus,
          rawMsg: result.message,
          debug: null as null,
        };
      }
      const url = result.imageUrl;
      const historyId: string | null = null;
      // 上游成功返回图片后再扣费记账，避免失败也扣点
      let chargeHistoryId: string | null = null;
      if (data.modelKey && data.prompt) {
        try {
          const charge = await db.consumeCreditsForGeneration({
            userId,
            modelKey: data.modelKey,
            prompt: data.prompt,
            idempotencyKey: `legacy-provider:${userId}:${data.modelKey}:${data.taskId}`,
          });
          if (charge.success) {
            chargeHistoryId = charge.history_id;
          } else {
            console.error("[foxapi-backup]", {
              modelKey: data.modelKey,
              stage: "deduction_not_charged",
              taskId: data.taskId,
              providerStatus: result.providerStatus,
              elapsedMs: result.elapsedMs,
            });
          }
        } catch {
          console.error("[foxapi-backup]", {
            modelKey: data.modelKey,
            stage: "deduction_exception",
            taskId: data.taskId,
            providerStatus: result.providerStatus,
            elapsedMs: result.elapsedMs,
          });
        }
      }
      const archivedUrl = await archiveSuccessfulImageUrl(url, {
        taskId: data.taskId,
        userId,
        modelKey: data.modelKey ?? null,
        cloudflareEnv,
      });
      if (data.modelName) {
        await attachImageToConsumedHistory({
          db,
          userId,
          modelName: data.modelName,
          imageUrl: archivedUrl,
          historyId: chargeHistoryId,
        });
      }
      return {
        status: "success" as const,
        reason: null as null,
        imageUrl: archivedUrl,
        historyId,
        message: null as string | null,
        code: null as number | null,
        taskStatus: result.providerStatus,
        rawMsg: null as string | null,
        debug: null as null,
      };
    }

    const { global_api_key } = await loadGlobalConfig(db);
    const pureApiKey = normalizeUpstreamApiKey(global_api_key);
    if (!pureApiKey) throw new Error("尚未配置全局 API Key，请联系管理员");

    const detailUrl = `https://api.wuyinkeji.com/api/async/detail?id=${encodeURIComponent(data.taskId)}`;
    const r = await fetchWithRetry(detailUrl, {
      method: "GET",
      headers: {
        "Content-Type": "application/json",
        Authorization: pureApiKey,
      },
    });
    const t = await r.text();
    const j = parseUpstreamResponse(t) as Record<string, JsonValue> | null;

    const rawMsg = (j?.msg ?? j?.message ?? null) as string | null;
    const rawDebug = j?.debug ?? asRecord(j?.data).debug ?? null;
    const taskStatus = Number.isFinite(Number(asRecord(j?.data).status))
      ? Number(asRecord(j?.data).status)
      : null;

    if (!r.ok) {
      return {
        status: "pending" as const,
        reason: null as null,
        imageUrl: null as string | null,
        message: `HTTP ${r.status}`,
        code: r.status,
        taskStatus,
        rawMsg,
        debug: rawDebug,
      };
    }
    const code = Number(j?.code);
    if (code >= 400) {
      console.error("[checkImageStatus] upstream code", code, rawMsg);
      return {
        status: "failed" as const,
        reason: "upstream" as const,
        imageUrl: null as string | null,
        message: friendlyUpstreamError(code),
        code,
        taskStatus,
        rawMsg,
        debug: rawDebug,
      };
    }
    if (taskStatus === 3) {
      const detailMsg: string = String(asRecord(j?.data).message ?? rawMsg ?? "");
      const isRefUrlIssue =
        /参考图|垫图|图片.*(下载|读取|获取|无法|失败|超时)|url.*(download|fetch|timeout|not.*found|404)|download.*image|fetch.*image/i.test(
          detailMsg,
        );
      if (isRefUrlIssue) {
        return {
          status: "failed" as const,
          reason: "ref_url" as const,
          imageUrl: null as string | null,
          message: detailMsg || "参考图读取失败，请检查链接是否为公开的 HTTPS 链接",
          code,
          taskStatus,
          rawMsg,
          debug: rawDebug,
        };
      }
      return {
        status: "failed" as const,
        reason: "rejected" as const,
        imageUrl: null as string | null,
        message: detailMsg || "任务被拒绝",
        code,
        taskStatus,
        rawMsg,
        debug: rawDebug,
      };
    }

    if (taskStatus === 2) {
      const url = extractImageUrl(j?.data) ?? extractImageUrl(j);
      if (url) {
        // 上游成功返回图片后再扣费记账，避免失败也扣点
        let chargeHistoryId: string | null = null;
        if (data.modelKey && data.prompt) {
          try {
            const charge = await db.consumeCreditsForGeneration({
              userId,
              modelKey: data.modelKey,
              prompt: data.prompt,
              idempotencyKey: `legacy-provider:${userId}:${data.modelKey}:${data.taskId}`,
            });
            if (charge.success) {
              chargeHistoryId = charge.history_id;
            } else {
              console.error("[checkImageStatus] 扣费返回失败", {
                message: charge.message,
              });
            }
          } catch (e) {
            console.error("[checkImageStatus] 扣费异常", e);
            return {
              status: "failed" as const,
              reason: "deduction" as const,
              imageUrl: null as string | null,
              message: "扣费失败，请稍后重试",
              code,
              taskStatus,
              rawMsg,
              debug: rawDebug,
            };
          }
        }
        const archivedUrl = await archiveSuccessfulImageUrl(url, {
          taskId: data.taskId,
          userId,
          modelKey: data.modelKey ?? null,
          cloudflareEnv,
        });
        if (data.modelName) {
          await attachImageToConsumedHistory({
            db,
            userId,
            modelName: data.modelName,
            imageUrl: archivedUrl,
            historyId: chargeHistoryId,
          });
        }
        return {
          status: "success" as const,
          reason: null as null,
          imageUrl: archivedUrl,
          historyId: chargeHistoryId,
          message: null as string | null,
          code,
          taskStatus,
          rawMsg,
          debug: rawDebug,
        };
      }
      return {
        status: "pending" as const,
        reason: null as null,
        imageUrl: null as string | null,
        message: "成功但URL未就绪",
        code,
        taskStatus,
        rawMsg,
        debug: rawDebug,
      };
    }
    return {
      status: "pending" as const,
      reason: null as null,
      imageUrl: null as string | null,
      message: `处理中 status=${asRecord(j?.data).status ?? "?"}`,
      code,
      taskStatus,
      rawMsg,
      debug: rawDebug,
    };
  });

// --- Role check ---
export const checkIsAdmin = createServerFn({ method: "POST" })
  .middleware([requireD1Auth])
  .handler(async ({ context }) => {
    const data = (await rolesFor(context.userId))
      .filter((role) => ["admin", "founder"].includes(role))
      .map((role) => ({ role }));
    const roles = (data ?? []).map((r) => r.role);
    return {
      isAdmin: roles.length > 0,
      isFounder: roles.includes("founder"),
    };
  });

// --- Analytics ---
export const adminGetAnalytics = createServerFn({ method: "POST" })
  .middleware([requireD1Auth])
  .handler(async ({ context }) => {
    await assertAdmin(context.userId);
    const { startUtc, endUtc } = getBeijingDayRange();
    const db = getBusinessDb(context);
    if (db.primary !== "d1" || !db.getAdminAnalyticsData)
      throw new Error("admin analytics requires D1 primary");
    const analytics = await db.getAdminAnalyticsData({ startUtc, endUtc });

    return {
      metrics: {
        todayUsers: analytics.todayUsers,
        todayCost: analytics.todayCost,
        totalUsers: analytics.totalUsers,
        totalIncome: analytics.totalIncome,
        totalSpent: analytics.totalSpent,
        totalBalance: analytics.totalBalance,
        unusedCoupons: analytics.unusedCoupons,
      },
      models: analytics.models,
      dayRange: {
        timezone: "Asia/Shanghai",
        startUtc,
        endUtc,
      },
      todayRegistrations: analytics.todayRegistrations.map((r) => ({
        id: r.id,
        email: r.email,
        credits: Number(r.credits ?? 0),
        created_at: r.created_at,
      })),
    };
  });

// --- Recharge packages ---
function normalizeRechargeFeatures(features: unknown): string[] {
  if (!Array.isArray(features)) return [];
  return features
    .map((item) => String(item ?? "").trim())
    .filter(Boolean)
    .slice(0, 20);
}

function assertHttpPurchaseUrl(purchaseUrl: string | null | undefined) {
  const trimmed = String(purchaseUrl ?? "").trim();
  if (trimmed && !/^https?:\/\//i.test(trimmed)) {
    throw new Error("购买链接必须以 http:// 或 https:// 开头");
  }
  return trimmed;
}

function mapRechargePackage(row: Omit<RechargePackage, "features"> & { features: unknown }) {
  const configuredPackage = getConfiguredRechargePackage(String(row.id));
  const isConfiguredVersion = Boolean(
    configuredPackage &&
    String(row.price) === configuredPackage.price &&
    Number(row.credits ?? 0) === configuredPackage.credits,
  );
  return {
    id: row.id as string,
    title: row.title as string,
    subtitle: (row.subtitle ?? "") as string,
    price: row.price as string,
    credits: Number(row.credits ?? 0),
    features: normalizeRechargeFeatures(row.features),
    badgeText: (row.badge_text ?? "") as string,
    isPopular: Boolean(row.is_popular),
    highlighted: Boolean(row.highlighted),
    isVisible: Boolean(row.is_visible),
    sortOrder: Number(row.sort_order ?? 0),
    buttonText: (row.button_text ?? "立即购买") as string,
    purchaseUrl: (row.purchase_url ?? "") as string,
    baseCredits: isConfiguredVersion ? configuredPackage!.baseCredits : Number(row.credits ?? 0),
    bonusCredits: isConfiguredVersion ? configuredPackage!.bonusCredits : 0,
    doubleCredits: isConfiguredVersion ? configuredPackage!.doubleCredits : false,
    note: isConfiguredVersion ? configuredPackage!.note : undefined,
    createdAt: row.created_at as string,
    updatedAt: row.updated_at as string,
  };
}

const rechargePackageInput = z.object({
  id: z.string().uuid().optional(),
  title: z.string().min(1).max(120),
  subtitle: z.string().max(300).nullable().optional(),
  price: z.string().min(1).max(40),
  credits: z.number().int().min(0).max(100000000),
  features: z.array(z.string().max(300)).max(20).optional().default([]),
  badgeText: z.string().max(80).nullable().optional(),
  isPopular: z.boolean().optional().default(false),
  highlighted: z.boolean().optional().default(false),
  isVisible: z.boolean().optional().default(true),
  sortOrder: z.number().int().min(-999999).max(999999).optional().default(0),
  buttonText: z.string().min(1).max(40).optional().default("立即购买"),
  purchaseUrl: z.string().max(1000).nullable().optional(),
});

export const listVisibleRechargePackages = createServerFn({
  method: "GET",
}).handler(async ({ context }) => {
  const db = getBusinessDb(context);
  const rows = await db.listRechargePackages();
  return rows.map((row) => mapRechargePackage(row));
});

export const listAdminRechargePackages = createServerFn({ method: "POST" })
  .middleware([requireD1Auth])
  .handler(async ({ context }) => {
    await assertAdmin(context.userId);
    const db = getBusinessDb(context);
    if (db.primary !== "d1") throw new Error("admin packages require D1 primary");
    return (await db.listRechargePackages({ includeHidden: true })).map(mapRechargePackage);
  });

export const upsertAdminRechargePackage = createServerFn({ method: "POST" })
  .middleware([requireD1Auth])
  .inputValidator((d) => rechargePackageInput.parse(d))
  .handler(async ({ data, context }) => {
    await assertAdmin(context.userId);
    const title = data.title.trim();
    const price = data.price.trim();
    if (!title) throw new Error("套餐名称不能为空");
    if (!price) throw new Error("价格不能为空");

    const features = normalizeRechargeFeatures(data.features);
    const purchaseUrl = assertHttpPurchaseUrl(data.purchaseUrl);
    const payload = {
      title,
      subtitle: data.subtitle?.trim() || null,
      price,
      credits: data.credits,
      features,
      badge_text: data.badgeText?.trim() || null,
      is_popular: data.isPopular,
      highlighted: data.highlighted,
      is_visible: data.isVisible,
      sort_order: data.sortOrder,
      button_text: data.buttonText.trim() || "立即购买",
      purchase_url: purchaseUrl,
    };

    const result = await getD1ConfigDb(context).upsertRechargePackage(payload);
    return { ok: true, id: result.id };
  });

export const hideAdminRechargePackage = createServerFn({ method: "POST" })
  .middleware([requireD1Auth])
  .inputValidator((d) => z.object({ id: z.string().uuid() }).parse(d))
  .handler(async ({ data, context }) => {
    await assertAdmin(context.userId);
    await getD1ConfigDb(context).hideRechargePackage(data.id);
    return { ok: true };
  });

export const deleteAdminRechargePackage = createServerFn({ method: "POST" })
  .middleware([requireD1Auth])
  .inputValidator((d) => z.object({ id: z.string().uuid() }).parse(d))
  .handler(async ({ data, context }) => {
    await assertAdmin(context.userId);
    await getD1ConfigDb(context).deleteRechargePackage(data.id);
    return { ok: true };
  });

// --- Ads ---
export const listActiveAds = createServerFn({ method: "GET" }).handler(async ({ context }) => {
  const db = getBusinessDb(context);
  const rows = await db.listAds();
  return rows
    .filter((row) => Boolean(row.is_active))
    .map((row) => ({
      id: String(row.id ?? ""),
      title: String(row.title ?? ""),
      link_url: (row.link_url ?? null) as string | null,
      sort_order: Number(row.sort_order ?? 0),
    }));
});

export const adminListAds = createServerFn({ method: "POST" })
  .middleware([requireD1Auth])
  .handler(async ({ context }) => {
    await assertAdmin(context.userId);
    const db = getBusinessDb(context);
    if (db.primary !== "d1") throw new Error("admin ads require D1 primary");
    return (await db.listAds()).map((row) => ({
      id: String(row.id ?? ""),
      title: String(row.title ?? ""),
      link_url: row.link_url == null ? null : String(row.link_url),
      is_active: Boolean(row.is_active),
      sort_order: Number(row.sort_order ?? 0),
      created_at: String(row.created_at ?? ""),
      updated_at: String(row.updated_at ?? ""),
    }));
  });

export const adminUpsertAd = createServerFn({ method: "POST" })
  .middleware([requireD1Auth])
  .inputValidator((d) =>
    z
      .object({
        id: z.string().uuid().optional(),
        title: z.string().min(1).max(200),
        link_url: z.string().max(500).nullable().optional(),
        is_active: z.boolean(),
        sort_order: z.number().int().min(0).max(9999),
      })
      .parse(d),
  )
  .handler(async ({ data, context }) => {
    await assertAdmin(context.userId);
    await getD1ConfigDb(context).upsertAd({
      id: data.id,
      title: data.title,
      link_url: data.link_url ?? null,
      is_active: data.is_active,
      sort_order: data.sort_order,
    });
    return { ok: true };
  });

export const adminDeleteAd = createServerFn({ method: "POST" })
  .middleware([requireD1Auth])
  .inputValidator((d) => z.object({ id: z.string().uuid() }).parse(d))
  .handler(async ({ data, context }) => {
    await assertAdmin(context.userId);
    await getD1ConfigDb(context).deleteAd(data.id);
    return { ok: true };
  });

// --- Announcements / 公告通知 ---
export const listAnnouncements = createServerFn({ method: "POST" })
  .middleware([requireD1Auth])
  .handler(async ({ context }) => {
    const db = getBusinessDb(context);
    return (await db.listAnnouncements())
      .filter((row) => Boolean(row.is_published))
      .sort(
        (a, b) =>
          Number(Boolean(b.is_pinned)) - Number(Boolean(a.is_pinned)) ||
          String(b.created_at ?? "").localeCompare(String(a.created_at ?? "")),
      )
      .slice(0, 50)
      .map((row) => ({
        id: String(row.id ?? ""),
        title: String(row.title ?? ""),
        content: String(row.content ?? ""),
        type: String(row.type ?? "info"),
        image_url: (row.image_url ?? null) as string | null,
        link_url: (row.link_url ?? null) as string | null,
        link_label: (row.link_label ?? null) as string | null,
        is_pinned: Boolean(row.is_pinned),
        created_at: String(row.created_at ?? ""),
      }));
  });

export const adminListAnnouncements = createServerFn({ method: "POST" })
  .middleware([requireD1Auth])
  .handler(async ({ context }) => {
    await assertAdmin(context.userId);
    const db = getBusinessDb(context);
    if (db.primary !== "d1") throw new Error("admin announcements require D1 primary");
    return (await db.listAnnouncements())
      .map((row) => ({
        id: String(row.id ?? ""),
        title: String(row.title ?? ""),
        content: String(row.content ?? ""),
        type: String(row.type ?? "info"),
        image_url: row.image_url == null ? null : String(row.image_url),
        link_url: row.link_url == null ? null : String(row.link_url),
        link_label: row.link_label == null ? null : String(row.link_label),
        is_pinned: Boolean(row.is_pinned),
        is_published: Boolean(row.is_published),
        created_at: String(row.created_at ?? ""),
        updated_at: String(row.updated_at ?? ""),
      }))
      .sort(
        (a, b) =>
          Number(Boolean(b.is_pinned)) - Number(Boolean(a.is_pinned)) ||
          String(b.created_at ?? "").localeCompare(String(a.created_at ?? "")),
      );
  });

export const adminUpsertAnnouncement = createServerFn({ method: "POST" })
  .middleware([requireD1Auth])
  .inputValidator((d) =>
    z
      .object({
        id: z.string().uuid().optional(),
        title: z.string().min(1).max(200),
        content: z.string().max(5000).default(""),
        type: z.enum(["info", "success", "warning", "promo"]).default("info"),
        image_url: z.string().max(1000).nullable().optional(),
        link_url: z.string().max(1000).nullable().optional(),
        link_label: z.string().max(100).nullable().optional(),
        is_pinned: z.boolean().default(false),
        is_published: z.boolean().default(true),
      })
      .parse(d),
  )
  .handler(async ({ data, context }) => {
    await assertAdmin(context.userId);
    const payload = {
      title: data.title,
      content: data.content ?? "",
      type: data.type,
      image_url: data.image_url ?? null,
      link_url: data.link_url ?? null,
      link_label: data.link_label ?? null,
      is_pinned: data.is_pinned,
      is_published: data.is_published,
    };
    await getD1ConfigDb(context).upsertAnnouncement({
      ...payload,
      id: data.id,
    });
    return { ok: true };
  });

export const adminDeleteAnnouncement = createServerFn({ method: "POST" })
  .middleware([requireD1Auth])
  .inputValidator((d) => z.object({ id: z.string().uuid() }).parse(d))
  .handler(async ({ data, context }) => {
    await assertAdmin(context.userId);
    await getD1ConfigDb(context).deleteAnnouncement(data.id);
    return { ok: true };
  });

// --- Founder: Admin role management ---
export const founderListAdmins = createServerFn({ method: "POST" })
  .middleware([requireD1Auth])
  .handler(async ({ context }) => {
    await assertFounder(context.userId);
    return listAdminIdentities();
  });

export const founderAddAdmin = createServerFn({ method: "POST" })
  .middleware([requireD1Auth])
  .inputValidator((d) => z.object({ email: z.string().trim().email() }).parse(d))
  .handler(async ({ data, context }) => {
    await assertFounder(context.userId);
    return addAdminIdentity(data.email);
  });

export const founderRemoveAdmin = createServerFn({ method: "POST" })
  .middleware([requireD1Auth])
  .inputValidator((d) => z.object({ userId: z.string().uuid() }).parse(d))
  .handler(async ({ data, context }) => {
    await assertFounder(context.userId);
    return removeAdminIdentity(data.userId);
  });

// --- Backend access password ---
export const verifyAdminAccessPassword = createServerFn({ method: "POST" })
  .middleware([requireD1Auth])
  .inputValidator((d) => z.object({ password: z.string().min(1).max(200) }).parse(d))
  .handler(async ({ data, context }) => {
    await assertAdmin(context.userId);
    const row = await getBusinessDb(context).getAdminSettings();
    const current = String(row?.access_password ?? "888888").trim();
    if (data.password.trim() !== current) throw new Error("访问密码错误");
    return { ok: true };
  });

export const founderGetAccessPassword = createServerFn({ method: "POST" })
  .middleware([requireD1Auth])
  .handler(async ({ context }) => {
    await assertFounder(context.userId);
    const data = await getBusinessDb(context).getAdminSettings();
    return {
      password: data?.access_password ?? "888888",
      updated_at: data?.updated_at ?? null,
    };
  });

export const founderSetAccessPassword = createServerFn({ method: "POST" })
  .middleware([requireD1Auth])
  .inputValidator((d) => z.object({ password: z.string().min(1).max(200) }).parse(d))
  .handler(async ({ data, context }) => {
    await assertFounder(context.userId);
    await getD1ConfigDb(context).updateAdminSettings({
      access_password: data.password.trim(),
    });
    return { ok: true };
  });

// --- Style templates & system prompt ---
export const listStyleTemplates = createServerFn({ method: "POST" })
  .middleware([requireD1Auth])
  .handler(async ({ context }) => {
    const db = getBusinessDb(context);
    return (await db.listStyleTemplates()).map((row) => ({
      id: String(row.id ?? ""),
      name: String(row.name ?? ""),
      image_url: (row.image_url ?? null) as string | null,
      sort_order: Number(row.sort_order ?? 0),
    }));
  });

export const adminListStyleTemplates = createServerFn({ method: "POST" })
  .middleware([requireD1Auth])
  .handler(async ({ context }) => {
    await assertAdmin(context.userId);
    const db = getBusinessDb(context);
    if (db.primary !== "d1") throw new Error("admin style templates require D1 primary");
    return (await db.listStyleTemplates())
      .map((row) => ({
        id: String(row.id ?? ""),
        name: String(row.name ?? ""),
        prompt: String(row.prompt ?? ""),
        image_url: row.image_url == null ? null : String(row.image_url),
        sort_order: Number(row.sort_order ?? 0),
        created_at: String(row.created_at ?? ""),
        updated_at: String(row.updated_at ?? ""),
      }))
      .sort((a, b) => Number(a.sort_order ?? 0) - Number(b.sort_order ?? 0));
  });

export const adminUpdateStyleTemplate = createServerFn({ method: "POST" })
  .middleware([requireD1Auth])
  .inputValidator((d) =>
    z
      .object({
        id: z.string().min(1).max(64),
        name: z.string().min(1).max(64).optional(),
        prompt: z.string().max(4000).optional(),
        image_url: z.string().max(1000).nullable().optional(),
      })
      .parse(d),
  )
  .handler(async ({ data, context }) => {
    await assertAdmin(context.userId);
    const { id, ...rest } = data;
    await getD1ConfigDb(context).updateStyleTemplate({ id, patch: rest });
    return { ok: true };
  });

export const adminCreateStyleTemplate = createServerFn({ method: "POST" })
  .middleware([requireD1Auth])
  .inputValidator((d) =>
    z
      .object({
        name: z.string().min(1).max(64),
        prompt: z.string().max(4000).optional().default(""),
        image_url: z.string().max(1000).nullable().optional(),
      })
      .parse(d),
  )
  .handler(async ({ data, context }) => {
    await assertAdmin(context.userId);
    const id = `tpl_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 7)}`;
    const templates = await getBusinessDb(context).listStyleTemplates();
    const sort_order =
      (Math.max(0, ...templates.map((row) => Number(row.sort_order ?? 0))) || 0) + 10;
    await getD1ConfigDb(context).createStyleTemplate({
      id,
      name: data.name,
      prompt: data.prompt ?? "",
      image_url: data.image_url ?? null,
      sort_order,
    });
    return { ok: true, id };
  });

export const adminDeleteStyleTemplate = createServerFn({ method: "POST" })
  .middleware([requireD1Auth])
  .inputValidator((d) => z.object({ id: z.string().min(1).max(64) }).parse(d))
  .handler(async ({ data, context }) => {
    await assertAdmin(context.userId);
    await getD1ConfigDb(context).deleteStyleTemplate(data.id);
    return { ok: true };
  });

export const adminGetSystemPrompt = createServerFn({ method: "POST" })
  .middleware([requireD1Auth])
  .handler(async ({ context }) => {
    await assertAdmin(context.userId);
    const data = await getBusinessDb(context).getAdminSettings();
    return {
      system_prompt: data?.system_prompt ?? "",
      updated_at: data?.updated_at ?? null,
    };
  });

export const adminSetSystemPrompt = createServerFn({ method: "POST" })
  .middleware([requireD1Auth])
  .inputValidator((d) => z.object({ system_prompt: z.string().max(4000) }).parse(d))
  .handler(async ({ data, context }) => {
    await assertAdmin(context.userId);
    await getD1ConfigDb(context).updateAdminSettings({
      system_prompt: data.system_prompt,
    });
    return { ok: true };
  });

export const adminGetImagePreviewMode = createServerFn({ method: "POST" })
  .middleware([requireD1Auth])
  .handler(async ({ context }) => {
    await assertAdmin(context.userId);
    const data = await getBusinessDb(context).getAdminSettings();
    const mode = data?.image_preview_mode;
    return {
      image_preview_mode:
        mode === "auto" || mode === "preview_only" || mode === "original_only"
          ? mode
          : "original_only",
      updated_at: data?.updated_at ?? null,
    } as { image_preview_mode: ImagePreviewMode; updated_at: string | null };
  });

export const adminSetImagePreviewMode = createServerFn({ method: "POST" })
  .middleware([requireD1Auth])
  .inputValidator((d) =>
    z
      .object({
        image_preview_mode: z.enum(["auto", "preview_only", "original_only"]),
      })
      .parse(d),
  )
  .handler(async ({ data, context }) => {
    await assertAdmin(context.userId);
    await getD1ConfigDb(context).updateAdminSettings({
      image_preview_mode: data.image_preview_mode,
    });
    return { ok: true };
  });

// Public: anyone (including unauthenticated) can fetch contact info to display
export const getContactInfo = createServerFn({ method: "GET" }).handler(async ({ context }) => {
  const data = await getBusinessDb(context).getAdminSettings();
  return {
    wechat: (data?.contact_wechat ?? "") as string,
    qq: (data?.contact_qq ?? "") as string,
  };
});

export const adminGetContactInfo = createServerFn({ method: "POST" })
  .middleware([requireD1Auth])
  .handler(async ({ context }) => {
    await assertAdmin(context.userId);
    const data = await getBusinessDb(context).getAdminSettings();
    return {
      wechat: (data?.contact_wechat ?? "") as string,
      qq: (data?.contact_qq ?? "") as string,
      updated_at: data?.updated_at ?? null,
    };
  });

export const adminSetContactInfo = createServerFn({ method: "POST" })
  .middleware([requireD1Auth])
  .inputValidator((d) =>
    z
      .object({
        wechat: z.string().max(120).default(""),
        qq: z.string().max(120).default(""),
      })
      .parse(d),
  )
  .handler(async ({ data, context }) => {
    await assertAdmin(context.userId);
    await getD1ConfigDb(context).updateAdminSettings({
      contact_wechat: data.wechat.trim(),
      contact_qq: data.qq.trim(),
    });
    return { ok: true };
  });

// Generate a random creative prompt from local templates. No external AI Gateway credits required.
export const generateRandomPrompt = createServerFn({ method: "POST" })
  .middleware([requireD1Auth])
  .handler(async ({ context }) => {
    rejectIsolatedExternalOperation(context);
    const pick = (items: readonly string[]) =>
      items[Math.floor(Math.random() * items.length)] ?? items[0] ?? "";

    const subjects = [
      "一只毛茸茸的小猫在阳光卧室里安静望向镜头",
      "一款高级感护肤品摆放在水波纹玻璃台面上",
      "一位穿黑色西装的年轻人在霓虹街头回眸",
      "一辆未来感电动跑车停在雨夜城市道路中央",
      "一杯冰镇气泡饮料放在夏日海边木桌上",
      "一组珠宝首饰陈列在深色丝绒与金色光影中",
      "一间极简风客厅被清晨自然光照亮",
      "一座赛博朋克城市在夜色中闪烁蓝紫色灯光",
      "一份精致甜点摆在高级餐厅的大理石桌面上",
      "一位国风少女站在烟雨山水与古建筑之间",
    ] as const;

    const scenes = [
      "背景干净留白，主体突出，适合商业海报",
      "环境充满电影感层次，远景有柔和虚化",
      "画面具有小红书封面质感，精致、明亮、耐看",
      "构图稳定，视觉中心明确，适合电商主图",
      "空间纵深明显，前景和背景形成自然层次",
    ] as const;

    const lighting = [
      "柔和自然光，边缘带一点金色轮廓光",
      "高级棚拍布光，明暗对比细腻",
      "雨夜霓虹反光，蓝紫色高光点缀",
      "清晨窗边光线，温暖通透",
      "低饱和柔光，质感安静克制",
    ] as const;

    const camera = [
      "85mm 人像镜头效果，浅景深，细节清晰",
      "微距摄影质感，材质纹理清楚可见",
      "广角空间摄影，线条干净，透视自然",
      "电影镜头语言，画面有故事感",
      "产品摄影视角，光泽、阴影和体积感突出",
    ] as const;

    const colors = [
      "整体色调高级灰与暖白结合",
      "配色以蓝紫霓虹和深黑为主",
      "奶油色、浅棕色和柔和金色搭配",
      "低饱和复古胶片色调",
      "清透明亮的自然色彩，干净不杂乱",
    ] as const;

    const details = [
      "主体边缘清晰，材质真实，画面无杂乱文字",
      "保留丰富细节，质感真实，适合高端品牌视觉",
      "氛围精致、有呼吸感，画面干净高级",
      "细节丰富但不过度复杂，适合直接用于宣传图",
      "构图有留白，方便后期添加标题和卖点文案",
    ] as const;

    const prompt =
      [
        pick(subjects),
        pick(scenes),
        pick(lighting),
        pick(camera),
        pick(colors),
        pick(details),
      ].join("，") + "。";

    return { prompt };
  });

export const adminTestModel = createServerFn({ method: "POST" })
  .middleware([requireD1Auth])
  .inputValidator((d) =>
    z
      .object({
        modelKey: z.string().min(1).max(64),
        prompt: z.string().min(1).max(500).optional(),
      })
      .parse(d),
  )
  .handler(async ({ data, context }) => {
    rejectIsolatedExternalOperation(context);
    const startedAt = Date.now();
    await assertAdmin(context.userId);
    const db = getBusinessDb(context);

    const { base_url } = await loadGlobalConfig(db);
    const model = await getBusinessModel(db, data.modelKey, true);
    if (!model) throw new Error("模型不存在");
    if (model.model_key === FOXAPI_BACKUP_MODEL_KEY) {
      const extraParams = sanitizeUpstreamExtraParams(model.extra_params) as Record<
        string,
        unknown
      >;
      const testImageUrl = [
        extraParams.testImageUrl,
        extraParams.test_image_url,
        extraParams.referenceImageUrl,
        extraParams.reference_image_url,
      ].find((value): value is string => typeof value === "string" && /^https?:\/\//i.test(value));
      if (!testImageUrl) {
        return {
          ok: false,
          stage: "config",
          message: "Backup model test requires extra_params.testImageUrl.",
          elapsedMs: Date.now() - startedAt,
          imageUrl: null as string | null,
        };
      }
      const submit = await submitFoxApiImageEdit({
        prompt: (data.prompt && data.prompt.trim()) || "a high quality product photo edit",
        imageUrl: testImageUrl,
      });
      if (!submit.ok) {
        return {
          ok: false,
          stage: "submit",
          message: submit.message,
          elapsedMs: Date.now() - startedAt,
          imageUrl: null as string | null,
        };
      }
      const deadline = Date.now() + 300_000;
      while (Date.now() < deadline) {
        await new Promise((r) => setTimeout(r, 2500));
        const poll = await pollFoxApiTask(submit.taskId);
        if (poll.status === "succeeded") {
          return {
            ok: true,
            stage: "result",
            message: "Test succeeded",
            elapsedMs: Date.now() - startedAt,
            imageUrl: poll.imageUrl,
          };
        }
        if (poll.status === "failed") {
          return {
            ok: false,
            stage: "result",
            message: poll.message,
            elapsedMs: Date.now() - startedAt,
            imageUrl: null as string | null,
          };
        }
      }
      return {
        ok: false,
        stage: "timeout",
        message: `Task submitted (taskId=${submit.taskId}), but did not complete within 300 seconds`,
        elapsedMs: Date.now() - startedAt,
        imageUrl: null as string | null,
      };
    }
    if (!model.api_url && !isConfiguredBananaModel(model)) {
      return {
        ok: false,
        stage: "config",
        message: "未配置 API 接口地址",
        elapsedMs: Date.now() - startedAt,
        imageUrl: null as string | null,
      };
    }

    const targetKey = getConfiguredModelApiKey(model);
    const pureApiKey = String(targetKey)
      .replace(/Bearer\s+/i, "")
      .trim();
    if (!pureApiKey) {
      return {
        ok: false,
        stage: "config",
        message: "未配置该模型或全局 API Key",
        elapsedMs: Date.now() - startedAt,
        imageUrl: null,
      };
    }

    const isGptImagePro = model.model_key === GPT_IMAGE_PRO_MODEL_KEY;
    const isBanana = isConfiguredBananaModel(model);
    const headers = buildModelUpstreamHeaders(pureApiKey, isBanana);
    const submitUrl = isGptImagePro
      ? GPT_IMAGE_PRO_VBL_GENERATIONS_URL
      : isBanana
        ? getBananaProviderUrl(model)
        : resolveUrl(base_url, model.api_url!);
    const promptKey = model.prompt_key || "prompt";
    const requestFormat = isBanana ? "sync_url" : model.request_format || "async_id";
    const testPrompt =
      (data.prompt && data.prompt.trim()) ||
      "a cute orange tabby kitten sitting in a sunny garden, soft natural light, high detail";

    // 占位符替换（同 generateImage 的精简版，不带参考图）
    const WAN_SIZE_MAP: Record<string, string> = { "1:1": "1280*1280" };
    const wanSize = WAN_SIZE_MAP["1:1"];
    const substitute = (v: JsonValue): JsonValue => {
      if (typeof v === "string") {
        return v
          .replace(/\{\{\s*wan_size\s*\}\}/g, wanSize)
          .replace(/\{\{\s*grok_aspect\s*\}\}/g, "1:1")
          .replace(/\{\{\s*size\s*\}\}/g, "1K")
          .replace(/\{\{\s*aspect\s*\}\}/g, "1:1")
          .replace(/\{\{\s*prompt\s*\}\}/g, testPrompt)
          .replace(/\{\{\s*urls\s*\}\}/g, "");
      }
      if (Array.isArray(v)) return v.map(substitute);
      if (v && typeof v === "object") {
        const o: Record<string, JsonValue> = {};
        for (const k of Object.keys(v)) o[k] = substitute(v[k]);
        return o;
      }
      return v;
    };
    const extra = substitute(sanitizeUpstreamExtraParams(model.extra_params)) as Record<
      string,
      unknown
    >;
    // 清掉空字符串占位（urls）
    for (const k of Object.keys(extra)) {
      if (extra[k] === "" || (Array.isArray(extra[k]) && (extra[k] as JsonValue[]).length === 0)) {
        delete extra[k];
      }
    }
    const body: Record<string, unknown> = isGptImagePro
      ? buildGptImageProProviderPayload({
          prompt: testPrompt,
          aspectRatio: "1:1",
          resolution: "1K",
          providerOptions: extra,
        })
      : isBanana
        ? buildBananaProviderPayload({
            model,
            prompt: testPrompt,
            aspectRatio: "1:1",
            resolution: "1K",
          })
        : { [promptKey]: testPrompt, ...extra };
    if (isGptImagePro) {
      console.info("[gpt-image-pro] provider request", {
        route: "/v1/images/generations",
        model: body.model,
        quality: body.quality,
        size: body.size,
        referenceImageCount: 0,
      });
    }

    // 提交
    let res: Response;
    try {
      res = await fetch(submitUrl, {
        method: "POST",
        headers,
        body: JSON.stringify(body),
      });
    } catch (e) {
      return {
        ok: false,
        stage: "submit",
        message: `网络错误：${e instanceof Error ? e.message : "fetch 失败"}`,
        elapsedMs: Date.now() - startedAt,
        imageUrl: null,
      };
    }
    const text = await res.text();
    const json = parseUpstreamResponse(text) as Record<string, JsonValue> | null;
    if (!res.ok) {
      const msg = (json?.msg ?? asRecord(json?.error).message ?? text ?? "")
        .toString()
        .slice(0, 300);
      return {
        ok: false,
        stage: "submit",
        message: `HTTP ${res.status}: ${msg || "(空响应)"}`,
        elapsedMs: Date.now() - startedAt,
        imageUrl: null,
      };
    }
    if (Number(json?.code) >= 400) {
      return {
        ok: false,
        stage: "submit",
        message: `上游 code=${json?.code}: ${(json?.msg ?? "").toString().slice(0, 200)}`,
        elapsedMs: Date.now() - startedAt,
        imageUrl: null,
      };
    }

    if (requestFormat === "sync_url") {
      const url = extractImageUrl(json ?? text);
      if (!url)
        return {
          ok: false,
          stage: "result",
          message: "上游未返回图片 URL",
          elapsedMs: Date.now() - startedAt,
          imageUrl: null,
        };
      return {
        ok: true,
        stage: "result",
        message: "测试成功",
        elapsedMs: Date.now() - startedAt,
        imageUrl: url,
      };
    }

    // 异步：轮询任务
    const taskId = (asRecord(json?.data).id ??
      json?.id ??
      json?.task_id ??
      (typeof json?.data === "string" ? json.data : null)) as string | null;
    if (!taskId) {
      return {
        ok: false,
        stage: "submit",
        message: `提交成功但未返回任务 ID：${text.slice(0, 200)}`,
        elapsedMs: Date.now() - startedAt,
        imageUrl: null,
      };
    }

    const deadline = Date.now() + 300_000; // 最多轮询 300s
    while (Date.now() < deadline) {
      await new Promise((r) => setTimeout(r, 2500));
      const detailUrl = `https://api.wuyinkeji.com/api/async/detail?id=${encodeURIComponent(taskId)}`;
      try {
        const r = await fetch(detailUrl, { method: "GET", headers });
        const t = await r.text();
        const j = parseUpstreamResponse(t) as Record<string, JsonValue> | null;
        if (!r.ok) continue;
        const status = Number(asRecord(j?.data).status);
        if (status === 2) {
          const url = extractImageUrl(j?.data) ?? extractImageUrl(j);
          if (url)
            return {
              ok: true,
              stage: "result",
              message: "测试成功",
              elapsedMs: Date.now() - startedAt,
              imageUrl: url,
            };
        }
        if (status === 3) {
          return {
            ok: false,
            stage: "result",
            message: `任务失败：${(asRecord(j?.data).message ?? j?.msg ?? "").toString().slice(0, 200) || "上游拒绝"}`,
            elapsedMs: Date.now() - startedAt,
            imageUrl: null,
          };
        }
      } catch {
        /* keep polling */
      }
    }
    return {
      ok: false,
      stage: "timeout",
      message: `任务已提交（taskId=${taskId}），但 300 秒内未生成完成`,
      elapsedMs: Date.now() - startedAt,
      imageUrl: null,
    };
  });

// Isolated full-site candidate only: reject before any paid or external operation.
function rejectIsolatedExternalOperation(context?: unknown): void {
  const env = getCloudflareEnvFromServerContext(context) as
    | { REAL_PAYMENT_ENABLED?: string }
    | undefined;
  if (env?.REAL_PAYMENT_ENABLED !== "production") {
    throw new Error("真实支付尚未启用；请等待正式配置完成");
  }
}

// This flag is supplied only by the reviewed generation-action runtime.
function requireProductionConnectedGeneration(context?: unknown): void {
  const env = getCloudflareEnvFromServerContext(context) as
    | {
        REAL_GENERATION_ENABLED?: string;
        REAL_GENERATION_ARCHIVER?: unknown;
      }
    | undefined;
  if (
    env?.REAL_GENERATION_ENABLED !== "production" &&
    env?.REAL_GENERATION_ENABLED !== "user-triggered"
  ) {
    throw new Error("真实模型尚未启用；请等待测试接入完成");
  }
}

const REAL_GENERATION_TEST_SCOPE = "r82-real-user-20261028";
function safeGenerationFailure(error: unknown, code: string): string {
  if (isProductionConnectedGeneration()) return code;
  return error instanceof Error ? error.message : code;
}
function isProductionConnectedGeneration(): boolean {
  const enabled = (
    globalThis as typeof globalThis & {
      __SHUNTU_CLOUDFLARE_ENV__?: { REAL_GENERATION_ENABLED?: string };
    }
  ).__SHUNTU_CLOUDFLARE_ENV__?.REAL_GENERATION_ENABLED;
  return enabled === "production" || enabled === "user-triggered";
}
function isCurrentGenerationTestTask(task: Pick<GenerationTask, "input_params">): boolean {
  const input = asRecord(task.input_params);
  return input.queueVersion === "userQueue" || input.shuntuTestScope === REAL_GENERATION_TEST_SCOPE;
}
