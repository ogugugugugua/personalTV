import { z } from 'zod';

/** Lowercase 64-char hex SHA-256 digest. */
export const Sha256Schema = z
  .string()
  .regex(/^[0-9a-f]{64}$/, 'Expected 64-character lowercase hex SHA-256');
export type Sha256 = z.infer<typeof Sha256Schema>;

/** Business night ID in YYYY-MM-DD (split at 12:00 Asia/Shanghai). */
export const NightIdSchema = z
  .string()
  .regex(/^\d{4}-\d{2}-\d{2}$/, 'Expected YYYY-MM-DD nightId');
export type NightId = z.infer<typeof NightIdSchema>;

/** Non-empty trimmed identifier bounded to 128 chars without control chars. */
export const NonEmptyIdSchema = z
  .string()
  .min(1)
  .max(128)
  .refine((val) => val.trim() === val, 'Identifier must not have leading/trailing whitespace')
  .refine((val) => !/[\u0000-\u001f\u007f]/.test(val), 'Identifier must not contain control characters');

export const NonNegativeIntSchema = z.number().int().min(0).max(Number.MAX_SAFE_INTEGER);
export const PositiveIntSchema = z.number().int().min(1).max(Number.MAX_SAFE_INTEGER);

export const LicenseStateSchema = z.enum([
  'offline_authorized',
  'official_player_only',
  'pending_review',
  'topic_only',
]);
export type LicenseState = z.infer<typeof LicenseStateSchema>;

export const ReadyStateSchema = z.enum(['ready', 'disabled']);
export type ReadyState = z.infer<typeof ReadyStateSchema>;

export const PlayIntentSchema = z.enum(['playing', 'paused', 'idle']);
export type PlayIntent = z.infer<typeof PlayIntentSchema>;

export const StartModeSchema = z.enum(['resume', 'fromStart']);
export type StartMode = z.infer<typeof StartModeSchema>;

export const EventOriginSchema = z.enum([
  'user_app_key',
  'auto_playout',
  'synthetic_healthcheck',
]);
export type EventOrigin = z.infer<typeof EventOriginSchema>;

export const BranchRoleSchema = z.enum(['counter', 'bridge', 'deep_dive']);
export type BranchRole = z.infer<typeof BranchRoleSchema>;
