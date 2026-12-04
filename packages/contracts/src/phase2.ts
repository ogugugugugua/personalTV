import { z } from 'zod';
import {
  NightIdSchema,
  NonEmptyIdSchema,
  PositiveIntSchema,
  Sha256Schema,
} from './domain-types.js';

function safeText(maxLength = 500) {
  return z
    .string()
    .min(1)
    .max(maxLength)
    .refine((val) => !/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/.test(val));
}

export const ReviewPolicyModeSchema = z.enum(['beginner_all_review', 'risk_tiered']);
export type ReviewPolicyMode = z.infer<typeof ReviewPolicyModeSchema>;

// Permissive `.passthrough()` on config objects preserves last-good compatibility on future keys.
export const AdminConfigSchema = z
  .object({
    review_policy: z
      .object({
        mode: ReviewPolicyModeSchema,
        high_risk_always_review: z.boolean(),
        late_night_calm_cutoff_hour: z.string().regex(/^\d{2}:\d{2}$/),
      })
      .passthrough(),
    budget_guard: z
      .object({
        monthly_api_cap_cny: z.number().finite().min(0).max(10_000),
        count_timeout_as_billed: z.boolean(),
        disable_auto_retry_on_timeout: z.boolean(),
      })
      .passthrough(),
    privacy_and_telemetry: z
      .object({
        record_strong_signals_locally: z.boolean(),
        upload_unknown_events: z.boolean(),
        watch_receipt_to_child: z.boolean(),
        weekly_behavior_report_default_on: z.boolean(),
        retain_voice_recordings: z.boolean(),
        campaign_view_stats_scheme: z.literal('scheme_a_none'),
      })
      .passthrough(),
    plugins: z
      .object({
        mini_series_shelf: z.object({ enabled: z.boolean() }).passthrough(),
        mini_series_post_episode_hook: z.object({ enabled: z.boolean() }).passthrough(),
        mini_series_optional_recap: z.object({ enabled: z.boolean() }).passthrough(),
        mini_series_soft_slot: z
          .object({
            enabled: z.boolean(),
            window: z.tuple([
              z.string().regex(/^\d{2}:\d{2}$/),
              z.string().regex(/^\d{2}:\d{2}$/),
            ]),
            max_per_night: z.literal(1),
            parent_consent_recorded: z.boolean(),
          })
          .passthrough(),
      })
      .passthrough(),
  })
  .passthrough();

export type AdminConfig = z.infer<typeof AdminConfigSchema>;

export function createDefaultAdminConfig(): AdminConfig {
  return {
    review_policy: {
      mode: 'beginner_all_review',
      high_risk_always_review: true,
      late_night_calm_cutoff_hour: '21:30',
    },
    budget_guard: {
      monthly_api_cap_cny: 50,
      count_timeout_as_billed: true,
      disable_auto_retry_on_timeout: true,
    },
    privacy_and_telemetry: {
      record_strong_signals_locally: true,
      upload_unknown_events: false,
      watch_receipt_to_child: false,
      weekly_behavior_report_default_on: false,
      retain_voice_recordings: false,
      campaign_view_stats_scheme: 'scheme_a_none',
    },
    plugins: {
      mini_series_shelf: { enabled: true },
      mini_series_post_episode_hook: { enabled: false },
      mini_series_optional_recap: { enabled: false },
      mini_series_soft_slot: {
        enabled: false,
        window: ['19:30', '21:00'],
        max_per_night: 1,
        parent_consent_recorded: false,
      },
    },
  };
}

export const ConfigDiffEntrySchema = z
  .object({
    path: z.string().min(1),
    oldValue: z.unknown(),
    newValue: z.unknown(),
  })
  .strict();

export type ConfigDiffEntry = z.infer<typeof ConfigDiffEntrySchema>;

export const InboxStatusSchema = z.enum(['received', 'verified', 'published', 'rejected']);
export type InboxStatus = z.infer<typeof InboxStatusSchema>;

export const InboxSubmissionInputSchema = z
  .object({
    submissionId: NonEmptyIdSchema,
    rawUrl: z
      .string()
      .min(1)
      .max(2048)
      .refine((v) => !/[\u0000-\u001f\u007f]/.test(v)),
    senderLabel: safeText(64),
    userNote: safeText(500).nullable().optional(),
    userVoicePath: safeText(512).nullable().optional(),
    targetCampaignDraftId: NonEmptyIdSchema.nullable().optional(),
    pinned: z.boolean().optional(),
  })
  .strict()
  .superRefine((val, ctx) => {
    // At least one human attachment or rawUrl; rejects spoofing empty sender labels
    if (val.senderLabel.trim().length === 0) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['senderLabel'],
        message: 'senderLabel must not be blank',
      });
    }
  });

export type InboxSubmissionInput = z.infer<typeof InboxSubmissionInputSchema>;

export interface InboxRecord {
  submissionId: string;
  rawUrl: string;
  userNote: string | null;
  userVoicePath: string | null;
  senderLabel: string;
  targetCampaignDraftId: string | null;
  status: InboxStatus;
  itemId: string | null;
  pinned: boolean;
  receivedAtMs: number;
  updatedAtMs: number;
}

export const CampaignStateSchema = z.enum(['draft', 'published', 'superseded', 'withdrawn']);
export type CampaignState = z.infer<typeof CampaignStateSchema>;

export const CampaignEpisodeInputSchema = z
  .object({
    episodeNo: z.number().int().min(1).max(5),
    itemId: NonEmptyIdSchema,
    expectedContentHash: Sha256Schema,
    shortTitle: safeText(120),
    questionText: safeText(200),
    evidence: z.array(safeText(240)).min(1).max(6),
    recapText: safeText(200).nullable().optional(),
  })
  .strict();

export type CampaignEpisodeInput = z.infer<typeof CampaignEpisodeInputSchema>;

export const CampaignDraftInputSchema = z
  .object({
    campaignId: NonEmptyIdSchema,
    revision: PositiveIntSchema.optional(),
    expectedEditVersion: z.number().int().min(0).max(Number.MAX_SAFE_INTEGER).optional(),
    title: safeText(120),
    firstNightId: NightIdSchema,
    episodes: z.array(CampaignEpisodeInputSchema).min(3).max(5),
  })
  .strict()
  .superRefine((draft, ctx) => {
    const sortedNos = [...draft.episodes.map((e) => e.episodeNo)].sort((a, b) => a - b);
    for (let i = 0; i < sortedNos.length; i += 1) {
      if (sortedNos[i] !== i + 1) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          path: ['episodes'],
          message: `Campaign episodes must be numbered continuously 1..${sortedNos.length}`,
        });
        break;
      }
    }

    const seenItems = new Set<string>();
    for (let i = 0; i < draft.episodes.length; i += 1) {
      const itemId = draft.episodes[i]!.itemId;
      if (seenItems.has(itemId)) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          path: ['episodes', i, 'itemId'],
          message: `Duplicate itemId in campaign: ${itemId}`,
        });
      }
      seenItems.add(itemId);
    }
  });

export type CampaignDraftInput = z.infer<typeof CampaignDraftInputSchema>;

export interface CampaignEpisodeRecord {
  campaignId: string;
  revision: number;
  episodeNo: number;
  itemId: string | null;
  expectedContentHash: string;
  shortTitle: string;
  questionText: string;
  evidence: string[];
  recapText: string | null;
}

export interface CampaignRevisionRecord {
  campaignId: string;
  revision: number;
  state: CampaignState;
  title: string;
  firstNightId: string;
  editVersion: number;
  publishedAtMs: number | null;
  createdAtMs: number;
  episodes: CampaignEpisodeRecord[];
}

export const InboxUpdateInputSchema = z
  .object({
    status: InboxStatusSchema.optional(),
    itemId: NonEmptyIdSchema.nullable().optional(),
    pinned: z.boolean().optional(),
  })
  .strict()
  .refine(
    (val) => val.status !== undefined || val.itemId !== undefined || val.pinned !== undefined,
    { message: 'At least one of status, itemId, or pinned must be provided' },
  );

export type InboxUpdateInput = z.infer<typeof InboxUpdateInputSchema>;

export const ConfigDiffRequestSchema = z
  .object({
    config: AdminConfigSchema,
  })
  .strict();

export type ConfigDiffRequest = z.infer<typeof ConfigDiffRequestSchema>;

export const ConfigPublishRequestSchema = z
  .object({
    expectedRevision: PositiveIntSchema,
    config: AdminConfigSchema,
  })
  .strict();

export type ConfigPublishRequest = z.infer<typeof ConfigPublishRequestSchema>;

export const ConfigRollbackRequestSchema = z
  .object({
    expectedRevision: PositiveIntSchema,
    targetRevision: PositiveIntSchema,
  })
  .strict();

export type ConfigRollbackRequest = z.infer<typeof ConfigRollbackRequestSchema>;

export const CampaignActionRequestSchema = z
  .object({
    expectedEditVersion: PositiveIntSchema,
  })
  .strict();

export type CampaignActionRequest = z.infer<typeof CampaignActionRequestSchema>;

export const DeliveryIdSchema = z
  .string()
  .regex(/^[a-zA-Z0-9][a-zA-Z0-9_-]{0,63}$/, 'Expected delivery_id matching ^[a-zA-Z0-9][a-zA-Z0-9_-]{0,63}$');

export const EmotionalIntensitySchema = z.enum(['calm', 'moderate', 'high']);
export type EmotionalIntensity = z.infer<typeof EmotionalIntensitySchema>;

export const DeliveryStatusSchema = z.enum(['receiving', 'verifying', 'committed', 'failed']);
export type DeliveryStatus = z.infer<typeof DeliveryStatusSchema>;

export const DeliveryManifestInputSchema = z
  .object({
    delivery_id: DeliveryIdSchema,
    source_key: NonEmptyIdSchema,
    source_url: z
      .string()
      .min(1)
      .max(2048)
      .refine((v) => !/[\u0000-\u001f\u007f]/.test(v)),
    canonical_work_id: NonEmptyIdSchema,
    license_state: z.literal('offline_authorized'),
    permission_note: safeText(500),
    file_size_bytes: PositiveIntSchema.max(8 * 1024 * 1024 * 1024),
    sha256: Sha256Schema,
    title: safeText(160),
    series: safeText(120).nullable().optional(),
    series_order: PositiveIntSchema.nullable().optional(),
    primary_subtopic: safeText(120).optional(),
    emotional_intensity: EmotionalIntensitySchema.optional(),
    target_campaign_draft_id: NonEmptyIdSchema.nullable().optional(),
    inbox_submission_id: NonEmptyIdSchema.nullable().optional(),
  })
  .strict();

export type DeliveryManifestInput = z.infer<typeof DeliveryManifestInputSchema>;

export interface DeliveryRecord {
  deliveryId: string;
  manifest: DeliveryManifestInput;
  status: DeliveryStatus;
  receivedBytes: number;
  itemId: string | null;
  durationMs: number | null;
  integratedLufs: number | null;
  truePeakDbtp: number | null;
  lraLu: number | null;
  errorMessage: string | null;
  createdAtMs: number;
  updatedAtMs: number;
}

export interface CampaignPreflightEpisodeResult {
  episodeNo: number;
  itemId: string | null;
  expectedContentHash: string;
  ready: boolean;
  issues: string[];
}

export interface CampaignPreflightWindowConflict {
  campaignId: string;
  revision: number;
  title: string;
  firstNightId: string;
  primaryEndNightId: string;
}

export interface CampaignPreflightResult {
  campaignId: string;
  revision: number;
  state: CampaignState;
  editVersion: number;
  readyToPublish: boolean;
  issues: string[];
  episodes: CampaignPreflightEpisodeResult[];
  windowConflicts: CampaignPreflightWindowConflict[];
}
