import { z } from 'zod';
import { PositiveIntSchema, Sha256Schema } from './domain-types.js';

export const MANIFEST_VERSION = 1 as const;
export const MEDIA_PROFILE_SDR_V1 = 'tv-sdr-v1' as const;

export const TARGET_INTEGRATED_LUFS = -16 as const;
export const INTEGRATED_LUFS_TOLERANCE = 1 as const;
export const ENCODE_TARGET_TRUE_PEAK_DBTP = -2 as const;
export const MAX_TRUE_PEAK_DBTP = -1.5 as const;

const SafeSlugSchema = z
  .string()
  .regex(/^[a-z0-9][a-z0-9_-]{0,63}$/, 'Expected safe lowercase slug (a-z, 0-9, -, _)');

const ExternalKeySchema = z
  .string()
  .regex(/^[a-zA-Z0-9][a-zA-Z0-9._:-]{0,127}$/, 'Expected safe externalKey')
  .refine((v) => !v.includes('..') && !v.includes('://'), 'externalKey must not contain ".." or "://"');

const SafeDisplayTextSchema = z
  .string()
  .min(1)
  .max(200)
  .refine((v) => v.trim().length > 0, 'Text must not be blank')
  .refine((v) => !/[\u0000-\u001f\u007f]/.test(v), 'Text must not contain control characters')
  .refine((v) => !v.includes('://'), 'Manifest text must not contain external URLs');

export const ManifestAudioSchema = z
  .object({
    integratedLufs: z
      .number()
      .finite()
      .min(TARGET_INTEGRATED_LUFS - INTEGRATED_LUFS_TOLERANCE)
      .max(TARGET_INTEGRATED_LUFS + INTEGRATED_LUFS_TOLERANCE),
    truePeakDbtp: z.number().finite().max(MAX_TRUE_PEAK_DBTP),
    lraLu: z.number().finite().min(0).max(40),
  })
  .strict();
export type ManifestAudio = z.infer<typeof ManifestAudioSchema>;

export const ManifestItemSchema = z
  .object({
    sourceKey: SafeSlugSchema,
    externalKey: ExternalKeySchema,
    series: SafeDisplayTextSchema.nullable().optional(),
    title: SafeDisplayTextSchema,
    order: z.number().int().min(0).max(Number.MAX_SAFE_INTEGER).optional(),
    sha256: Sha256Schema,
    bytes: PositiveIntSchema,
    durationMs: PositiveIntSchema,
    audio: ManifestAudioSchema,
  })
  .strict();
export type ManifestItem = z.infer<typeof ManifestItemSchema>;

export const MediaManifestSchema = z
  .object({
    manifestVersion: z.literal(MANIFEST_VERSION),
    batchId: SafeSlugSchema,
    profile: z.literal(MEDIA_PROFILE_SDR_V1),
    items: z.array(ManifestItemSchema).min(1),
  })
  .strict()
  .superRefine((manifest, ctx) => {
    const seenKeys = new Set<string>();
    for (let i = 0; i < manifest.items.length; i += 1) {
      const item = manifest.items[i]!;
      const composite = `${item.sourceKey}\u0000${item.externalKey}`;
      if (seenKeys.has(composite)) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          path: ['items', i, 'externalKey'],
          message: `Duplicate (sourceKey, externalKey) pair: (${item.sourceKey}, ${item.externalKey})`,
        });
      }
      seenKeys.add(composite);
    }
  });
export type MediaManifest = z.infer<typeof MediaManifestSchema>;

export type ParseManifestResult =
  | { ok: true; value: MediaManifest }
  | { ok: false; error: string };

/** Validate an incoming batch manifest.json payload against Phase 1 media rules. */
export function parseMediaManifest(input: unknown): ParseManifestResult {
  const result = MediaManifestSchema.safeParse(input);
  if (!result.success) {
    return {
      ok: false,
      error: result.error.issues
        .map((issue) => `${issue.path.join('.') || '<root>'}: ${issue.message}`)
        .join('; '),
    };
  }
  return { ok: true, value: result.data };
}
