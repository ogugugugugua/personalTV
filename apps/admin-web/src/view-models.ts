import {
  CampaignDraftInputSchema,
  type AdminConfig,
  type CampaignDraftInput,
  type DeliveryStatus,
  type InboxStatus,
} from '@laodou/contracts';

export interface PluginMatrixRow {
  key:
    | 'mini_series_shelf'
    | 'mini_series_post_episode_hook'
    | 'mini_series_optional_recap'
    | 'mini_series_soft_slot';
  label: string;
  configured: boolean;
  effective: boolean;
  reason: string;
}

/**
 * Compute 3-state plugin matrix: configured flag vs live TV effective status vs explicit non-effective reason.
 */
export function evaluatePluginMatrix(config: AdminConfig): PluginMatrixRow[] {
  const shelfEnabled = config.plugins.mini_series_shelf.enabled;
  const hookEnabled = config.plugins.mini_series_post_episode_hook.enabled;
  const recapEnabled = config.plugins.mini_series_optional_recap.enabled;
  const softSlot = config.plugins.mini_series_soft_slot;

  return [
    {
      key: 'mini_series_shelf',
      label: '片架首屏「今晚专题」直入卡（3熟+1桥+1新+1专题）',
      configured: shelfEnabled,
      effective: shelfEnabled,
      reason: shelfEnabled ? '生效中（Slice 2.5 大屏直入卡渲染待联调）' : '管理员在配置中已关闭',
    },
    {
      key: 'mini_series_post_episode_hook',
      label: '手选片尾已发行下集钩子（12 秒无初始焦点卡）',
      configured: hookEnabled,
      effective: false,
      reason: hookEnabled
        ? '未生效：Phase 3 大屏片尾钩子功能尚未交付'
        : '管理员已关闭（且 Phase 3 尚未交付）',
    },
    {
      key: 'mini_series_optional_recap',
      label: '可选 15 秒粤语前情（「上集讲到边？」入口）',
      configured: recapEnabled,
      effective: false,
      reason: recapEnabled
        ? '未生效：Phase 3 粤语前情音频能力尚未交付'
        : '管理员已关闭（且 Phase 3 尚未交付）',
    },
    {
      key: 'mini_series_soft_slot',
      label: `19:30–21:00 被动轮播软档期（${softSlot.window[0]}–${softSlot.window[1]}，每晚最多 1 集）`,
      configured: softSlot.enabled,
      effective: false,
      reason: softSlot.enabled
        ? softSlot.parent_consent_recorded
          ? '未生效：Phase 4+ 软档期自动顺播尚未交付'
          : '未生效：缺少父母书面同意记录（parent_consent_recorded=false），且 Phase 4+ 尚未交付'
        : '管理员已关闭（且 Phase 4+ 尚未交付）',
    },
  ];
}

export function formatInboxStatusLabel(status: InboxStatus): string {
  switch (status) {
    case 'received':
      return '已收件';
    case 'verified':
      return '已通过校验';
    case 'published':
      return '已发布上屏';
    case 'rejected':
      return '已退回';
  }
}

export function formatDeliveryStatusLabel(status: DeliveryStatus): string {
  switch (status) {
    case 'receiving':
      return '接收中';
    case 'verifying':
      return '核验中';
    case 'committed':
      return '已入库';
    case 'failed':
      return '核验失败';
  }
}

export function formatMinutesHHMM(localMinutes: number): string {
  const clamped = Math.max(0, Math.min(1439, Math.floor(localMinutes)));
  const hh = String(Math.floor(clamped / 60)).padStart(2, '0');
  const mm = String(clamped % 60).padStart(2, '0');
  return `${hh}:${mm}`;
}

export function formatDurationLabel(durationMs: number): string {
  const totalSec = Math.max(0, Math.round(durationMs / 1000));
  const min = Math.floor(totalSec / 60);
  const sec = totalSec % 60;
  return `${min}:${String(sec).padStart(2, '0')}`;
}

export function createSubmissionId(nowMs: number, suffix = ''): string {
  const cleanSuffix = suffix
    .trim()
    .replace(/[^a-zA-Z0-9_-]/g, '')
    .slice(0, 16);
  return cleanSuffix ? `sub_${nowMs}_${cleanSuffix}` : `sub_${nowMs}`;
}

export function validateCampaignDraftInput(
  raw: unknown,
): { ok: true; data: CampaignDraftInput } | { ok: false; error: string } {
  const parsed = CampaignDraftInputSchema.safeParse(raw);
  if (!parsed.success) {
    return {
      ok: false,
      error: parsed.error.issues
        .map((i) => `${i.path.join('.') || '<root>'}: ${i.message}`)
        .join('; '),
    };
  }
  return { ok: true, data: parsed.data };
}
