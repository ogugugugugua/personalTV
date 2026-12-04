import type {
  AdminConfig,
  CampaignPreflightResult,
  CampaignRevisionRecord,
  ConfigDiffEntry,
  DeliveryRecord,
  InboxRecord,
} from '@laodou/contracts';
import {
  AdminApiClient,
  AdminApiError,
  type AdminCampaignScheduleData,
  type AdminCatalogItem,
  type AdminConfigRevisionRecord,
  type AdminStatusData,
} from './api-client.js';
import { clearEl, el } from './dom.js';
import {
  createSubmissionId,
  evaluatePluginMatrix,
  formatDeliveryStatusLabel,
  formatDurationLabel,
  formatInboxStatusLabel,
  formatMinutesHHMM,
  validateCampaignDraftInput,
} from './view-models.js';

const TOKEN_STORAGE_KEY = 'laodou_admin_bearer_token';

type ActiveTab = 'todo' | 'campaigns' | 'settings';

interface DraftEpisodeFormState {
  episodeNo: number;
  itemId: string;
  expectedContentHash: string;
  shortTitle: string;
  questionText: string;
  evidenceText: string;
  recapText: string;
}

interface DraftFormState {
  campaignId: string;
  revision: number | undefined;
  expectedEditVersion: number | undefined;
  title: string;
  firstNightId: string;
  episodes: DraftEpisodeFormState[];
}

interface AppState {
  activeTab: ActiveTab;
  loading: boolean;
  notice: { kind: 'info' | 'error' | 'ok'; text: string } | null;
  status: AdminStatusData | null;
  catalog: AdminCatalogItem[];
  inbox: InboxRecord[];
  deliveries: DeliveryRecord[];
  campaigns: CampaignRevisionRecord[];
  schedule: AdminCampaignScheduleData | null;
  activeConfig: AdminConfigRevisionRecord | null;
  configHistory: AdminConfigRevisionRecord[];
  draftConfig: AdminConfig | null;
  diffPreview: { baseRevision: number; entries: ConfigDiffEntry[] } | null;
  preflightResult: CampaignPreflightResult | null;
  confirmWithdrawKey: string | null;
  confirmDeleteDeliveryId: string | null;
  confirmRollbackRev: number | null;
  draftForm: DraftFormState;
}

function defaultDraftForm(): DraftFormState {
  const today = new Date().toISOString().slice(0, 10);
  return {
    campaignId: 'camp_series_01',
    revision: undefined,
    expectedEditVersion: undefined,
    title: '',
    firstNightId: today,
    episodes: [1, 2, 3].map((no) => ({
      episodeNo: no,
      itemId: '',
      expectedContentHash: '',
      shortTitle: '',
      questionText: '',
      evidenceText: '',
      recapText: '',
    })),
  };
}

function loadStoredToken(): string | null {
  try {
    const val = window.sessionStorage.getItem(TOKEN_STORAGE_KEY);
    return val && val.trim().length > 0 ? val.trim() : null;
  } catch {
    return null;
  }
}

function saveStoredToken(token: string | null): void {
  try {
    if (token && token.trim().length > 0) {
      window.sessionStorage.setItem(TOKEN_STORAGE_KEY, token.trim());
    } else {
      window.sessionStorage.removeItem(TOKEN_STORAGE_KEY);
    }
  } catch {
    // Ignore storage unavailability
  }
}

function cloneConfig(cfg: AdminConfig): AdminConfig {
  return JSON.parse(JSON.stringify(cfg)) as AdminConfig;
}

function mountApp(): void {
  const root = document.getElementById('app');
  if (!root) return;

  let currentToken: string | null = loadStoredToken();
  const api = new AdminApiClient({
    getToken: () => currentToken,
  });

  const state: AppState = {
    activeTab: 'todo',
    loading: false,
    notice: null,
    status: null,
    catalog: [],
    inbox: [],
    deliveries: [],
    campaigns: [],
    schedule: null,
    activeConfig: null,
    configHistory: [],
    draftConfig: null,
    diffPreview: null,
    preflightResult: null,
    confirmWithdrawKey: null,
    confirmDeleteDeliveryId: null,
    confirmRollbackRev: null,
    draftForm: defaultDraftForm(),
  };

  function handleError(err: unknown): void {
    if (err instanceof AdminApiError && err.status === 401) {
      currentToken = null;
      saveStoredToken(null);
      state.notice = { kind: 'error', text: 'Bearer 凭据无效或已失效，请重新输入管理令牌。' };
      render();
      return;
    }
    const msg = err instanceof Error ? err.message : String(err);
    state.notice = { kind: 'error', text: msg };
    render();
  }

  async function refreshAll(preserveNotice = false): Promise<void> {
    if (!currentToken) {
      render();
      return;
    }
    state.loading = true;
    if (!preserveNotice) {
      state.notice = null;
    }
    render();

    try {
      const [status, catalog, inbox, deliveries, campaigns, schedule, cfg] = await Promise.all([
        api.getStatus(),
        api.getCatalog(),
        api.listInbox({ limit: 100 }),
        api.listDeliveries(),
        api.listCampaigns(),
        api.getCampaignSchedule(),
        api.getConfig(20),
      ]);
      state.status = status;
      state.catalog = catalog;
      state.inbox = inbox;
      state.deliveries = deliveries;
      state.campaigns = campaigns;
      state.schedule = schedule;
      state.activeConfig = cfg.active;
      state.configHistory = cfg.history;
      if (!state.draftConfig) {
        state.draftConfig = cloneConfig(cfg.active.config);
      }
      state.confirmWithdrawKey = null;
      state.confirmDeleteDeliveryId = null;
      state.confirmRollbackRev = null;
    } catch (err) {
      handleError(err);
      return;
    } finally {
      state.loading = false;
    }
    render();
  }

  function renderAuthGate(): HTMLElement {
    const tokenInput = el('input', {
      className: 'input',
      attrs: {
        type: 'password',
        placeholder: '输入 LAODOU_ADMIN_TOKEN (Bearer)',
        autocomplete: 'off',
      },
    });
    const form = el('form', { className: 'card auth-card' }, [
      el('h1', { className: 'title-lg' }, ['老豆私人内参台 · 编审工作台']),
      el('p', { className: 'muted' }, [
        '本地统一 Bearer 认证模式。请输入管理令牌以解锁收件箱、迷你专题周与系统开关。',
      ]),
      state.notice
        ? el('div', { className: `banner banner-${state.notice.kind}` }, [state.notice.text])
        : null,
      el('label', { className: 'field-label' }, ['管理 Bearer Token']),
      tokenInput,
      el('div', { className: 'row-actions' }, [
        el('button', { className: 'btn btn-primary', attrs: { type: 'submit' } }, ['验证并进入工作台']),
      ]),
    ]);

    form.addEventListener('submit', (ev) => {
      ev.preventDefault();
      const val = tokenInput.value.trim();
      if (!val) {
        state.notice = { kind: 'error', text: '请输入非空 Bearer Token。' };
        render();
        return;
      }
      currentToken = val;
      saveStoredToken(val);
      void refreshAll(false);
    });

    return el('main', { className: 'shell shell-centered' }, [form]);
  }

  function renderHeader(): HTMLElement {
    const quota = state.status?.shelfQuota;
    const quotaText = quota
      ? `${quota.familiarSlots}熟 + ${quota.bridgeSlots}桥 + ${quota.noveltySlots}新 + ${quota.campaignSlots}专题`
      : '加载中';
    const timeText = state.status
      ? `${state.status.currentNightId} · ${formatMinutesHHMM(state.status.currentLocalMinutes)}`
      : '--';

    return el('header', { className: 'topbar' }, [
      el('div', { className: 'topbar-main' }, [
        el('div', {}, [
          el('h1', { className: 'brand-title' }, ['老豆私人内参台 · 客厅工作台']),
          el('div', { className: 'status-strip' }, [
            el('span', { className: 'pill' }, [`营业夜：${timeText}`]),
            el('span', { className: 'pill' }, [`片架：${quotaText}`]),
            el('span', { className: 'pill' }, [`可播库：${state.status?.playableItemCount ?? 0} 条`]),
            el('span', { className: 'pill' }, [`配置 v${state.status?.activeConfigRevision ?? '-'}`]),
          ]),
        ]),
        el('div', { className: 'row-actions' }, [
          el(
            'button',
            {
              className: 'btn btn-secondary',
              attrs: { type: 'button', ...(state.loading ? { disabled: 'true' } : {}) },
              onClick: () => void refreshAll(false),
            },
            [state.loading ? '刷新中...' : '刷新状态'],
          ),
          el(
            'button',
            {
              className: 'btn btn-ghost',
              attrs: { type: 'button' },
              onClick: () => {
                currentToken = null;
                saveStoredToken(null);
                state.status = null;
                state.draftConfig = null;
                state.notice = { kind: 'info', text: '已清除本会话管理凭据。' };
                render();
              },
            },
            ['锁定退出'],
          ),
        ]),
      ]),
      el('nav', { className: 'tabs', attrs: { role: 'tablist' } }, [
        el(
          'button',
          {
            className: `tab-btn ${state.activeTab === 'todo' ? 'is-active' : ''}`,
            attrs: { type: 'button', role: 'tab' },
            onClick: () => {
              state.activeTab = 'todo';
              render();
            },
          },
          ['1. 待办与投喂'],
        ),
        el(
          'button',
          {
            className: `tab-btn ${state.activeTab === 'campaigns' ? 'is-active' : ''}`,
            attrs: { type: 'button', role: 'tab' },
            onClick: () => {
              state.activeTab = 'campaigns';
              render();
            },
          },
          ['2. 片库与专题'],
        ),
        el(
          'button',
          {
            className: `tab-btn ${state.activeTab === 'settings' ? 'is-active' : ''}`,
            attrs: { type: 'button', role: 'tab' },
            onClick: () => {
              state.activeTab = 'settings';
              render();
            },
          },
          ['3. 系统设置'],
        ),
      ]),
    ]);
  }

  function renderTodoTab(): HTMLElement {
    const failedDeliveries = state.deliveries.filter((d) => d.status === 'failed');
    const alerts: string[] = [];
    if (state.status && state.status.playableItemCount === 0) {
      alerts.push('当前可播片库为 0 条，客厅开机将无片可播，请尽快核验导入素材。');
    }
    if (failedDeliveries.length > 0) {
      alerts.push(`有 ${failedDeliveries.length} 条外源投递核验失败，请前往「片库与专题」查看错误并清理。`);
    }

    const urlInput = el('input', {
      className: 'input',
      attrs: { type: 'url', placeholder: 'https://example.com/...（候选灵感链接）', required: 'true' },
    });
    const senderInput = el('input', {
      className: 'input',
      attrs: { type: 'text', value: '儿子', placeholder: '推荐人称呼（如：儿子 / 女儿）', required: 'true' },
    });
    const noteInput = el('input', {
      className: 'input',
      attrs: { type: 'text', placeholder: '给父亲的一句推荐附言（可选）' },
    });
    const targetDraftInput = el('input', {
      className: 'input',
      attrs: { type: 'text', placeholder: '投入专题草稿 ID（可选，如 camp_cable）' },
    });
    const pinnedCheck = el('input', { attrs: { type: 'checkbox' } });

    const submitForm = el('form', { className: 'stack-sm' }, [
      el('label', { className: 'field-label' }, ['灵感链接 URL']),
      urlInput,
      el('div', { className: 'grid-2' }, [
        el('div', {}, [el('label', { className: 'field-label' }, ['投递人标签']), senderInput]),
        el('div', {}, [el('label', { className: 'field-label' }, ['目标专题草稿 ID']), targetDraftInput]),
      ]),
      el('label', { className: 'field-label' }, ['推荐附言']),
      noteInput,
      el('label', { className: 'checkbox-row' }, [pinnedCheck, el('span', {}, ['优先置顶处理'])]),
      el('div', { className: 'row-actions' }, [
        el('button', { className: 'btn btn-primary', attrs: { type: 'submit' } }, ['提交到收件箱']),
      ]),
    ]);

    submitForm.addEventListener('submit', (ev) => {
      ev.preventDefault();
      const rawUrl = urlInput.value.trim();
      const senderLabel = senderInput.value.trim();
      if (!rawUrl || !senderLabel) {
        state.notice = { kind: 'error', text: '请填写链接 URL 与投递人标签。' };
        render();
        return;
      }
      const userNote = noteInput.value.trim();
      const targetDraft = targetDraftInput.value.trim();
      void (async () => {
        try {
          const res = await api.submitInbox({
            submissionId: createSubmissionId(Date.now(), senderLabel),
            rawUrl,
            senderLabel,
            ...(userNote ? { userNote } : {}),
            ...(targetDraft ? { targetCampaignDraftId: targetDraft } : {}),
            pinned: pinnedCheck.checked,
          });
          state.notice = {
            kind: 'ok',
            text: res.deduplicated
              ? `命中幂等收件：${res.item.submissionId}`
              : `已收件：${res.item.submissionId}`,
          };
          await refreshAll(true);
        } catch (err) {
          handleError(err);
        }
      })();
    });

    const inboxCards = state.inbox.map((item) => {
      const linkSelect = el('select', { className: 'input input-sm' }, [
        el('option', { attrs: { value: '' } }, ['-- 关联片库条目（可选） --']),
        ...state.catalog.map((cat) =>
          el(
            'option',
            {
              attrs: {
                value: cat.itemId,
                ...(item.itemId === cat.itemId ? { selected: 'true' } : {}),
              },
            },
            [`${cat.title} (${cat.itemId})`],
          ),
        ),
      ]);

      const runPatch = async (patch: {
        status?: InboxRecord['status'];
        itemId?: string | null;
        pinned?: boolean;
      }) => {
        try {
          await api.updateInbox(item.submissionId, patch);
          state.notice = { kind: 'ok', text: `已更新收件 ${item.submissionId}` };
          await refreshAll(true);
        } catch (err) {
          handleError(err);
        }
      };

      return el('article', { className: 'item-card' }, [
        el('div', { className: 'item-head' }, [
          el('strong', {}, [item.rawUrl]),
          el('span', { className: `badge badge-${item.status}` }, [
            `${formatInboxStatusLabel(item.status)}${item.pinned ? ' · 置顶' : ''}`,
          ]),
        ]),
        el('div', { className: 'muted small' }, [
          `ID: ${item.submissionId} | 投递人: ${item.senderLabel}${item.targetCampaignDraftId ? ` | 专题草稿: ${item.targetCampaignDraftId}` : ''}${item.itemId ? ` | 已关联: ${item.itemId}` : ''}`,
        ]),
        item.userNote ? el('p', { className: 'note-text' }, [`附言：${item.userNote}`]) : null,
        el('div', { className: 'row-actions wrap' }, [
          linkSelect,
          el(
            'button',
            {
              className: 'btn btn-secondary',
              attrs: { type: 'button' },
              onClick: () => {
                const selectedItem = linkSelect.value || null;
                void runPatch({
                  status: 'verified',
                  ...(selectedItem !== null ? { itemId: selectedItem } : {}),
                });
              },
            },
            ['批准 / 标记已校验'],
          ),
          el(
            'button',
            {
              className: 'btn btn-danger',
              attrs: { type: 'button' },
              onClick: () => void runPatch({ status: 'rejected' }),
            },
            ['退回'],
          ),
          el(
            'button',
            {
              className: 'btn btn-ghost',
              attrs: { type: 'button' },
              onClick: () => void runPatch({ pinned: !item.pinned }),
            },
            [item.pinned ? '取消置顶' : '置顶'],
          ),
        ]),
      ]);
    });

    return el('section', { className: 'tab-grid' }, [
      alerts.length > 0
        ? el('section', { className: 'card card-alert' }, [
            el('h2', { className: 'card-title' }, ['异常优先置顶告警']),
            el('ul', { className: 'plain-list' }, alerts.map((a) => el('li', {}, [a]))),
          ])
        : null,
      el('section', { className: 'card' }, [
        el('h2', { className: 'card-title' }, ['快捷投喂 / 收藏候选链接']),
        submitForm,
      ]),
      el('section', { className: 'card' }, [
        el('h2', { className: 'card-title' }, [`待办收件箱 (${state.inbox.length})`]),
        inboxCards.length > 0
          ? el('div', { className: 'stack-md' }, inboxCards)
          : el('p', { className: 'muted' }, ['暂无收件箱记录。']),
      ]),
    ]);
  }

  function renderCatalogAndCampaignsTab(): HTMLElement {
    const activeEntry = state.schedule?.activeCampaign ?? null;
    const scheduleBanner = activeEntry
      ? el('div', { className: 'stack-sm' }, [
          el('div', { className: 'item-head' }, [
            el('strong', {}, [`当前激活专题：${activeEntry.campaign.title}`]),
            el('span', { className: 'badge badge-published' }, [
              activeEntry.view.inCatchUpWindow ? '7天补看期内' : '首屏主打窗口中',
            ]),
          ]),
          el('div', { className: 'muted small' }, [
            `首播夜：${activeEntry.campaign.firstNightId} | 补看截止：${activeEntry.view.catchUpEndsNightId} | 今晚主打：${activeEntry.view.tonightEpisode ? `第 ${activeEntry.view.tonightEpisode.episodeNo} 集（${activeEntry.view.tonightEpisode.status}）` : '暂无'}`,
          ]),
        ])
      : el('p', { className: 'muted' }, [
          '当前时刻无生效迷你专题周，大屏片架保持 3熟 + 2桥 + 1新。',
        ]);

    // Existing campaigns list (Scheme A: strictly zero click/watch telemetry)
    const campaignRows = state.campaigns.map((camp) => {
      const key = `${camp.campaignId}#${camp.revision}`;
      const isConfirming = state.confirmWithdrawKey === key;
      return el('article', { className: 'item-card' }, [
        el('div', { className: 'item-head' }, [
          el('strong', {}, [`${camp.title} (${camp.campaignId} · rev ${camp.revision})`]),
          el('span', { className: `badge badge-${camp.state}` }, [
            `${camp.state} · edit v${camp.editVersion}`,
          ]),
        ]),
        el('div', { className: 'muted small' }, [
          `首夜：${camp.firstNightId} | 集数：${camp.episodes.length} 集（方案 A：零单集观看统计）`,
        ]),
        el('div', { className: 'row-actions wrap' }, [
          camp.state === 'draft'
            ? el(
                'button',
                {
                  className: 'btn btn-secondary',
                  attrs: { type: 'button' },
                  onClick: () => {
                    state.draftForm = {
                      campaignId: camp.campaignId,
                      revision: camp.revision,
                      expectedEditVersion: camp.editVersion,
                      title: camp.title,
                      firstNightId: camp.firstNightId,
                      episodes: camp.episodes.map((ep) => ({
                        episodeNo: ep.episodeNo,
                        itemId: ep.itemId ?? '',
                        expectedContentHash: ep.expectedContentHash,
                        shortTitle: ep.shortTitle,
                        questionText: ep.questionText,
                        evidenceText: ep.evidence.join('\n'),
                        recapText: ep.recapText ?? '',
                      })),
                    };
                    state.preflightResult = null;
                    state.notice = { kind: 'info', text: `已载入草稿 ${camp.campaignId} rev ${camp.revision}` };
                    render();
                  },
                },
                ['载入到编辑器'],
              )
            : null,
          camp.state === 'draft' || camp.state === 'published'
            ? isConfirming
              ? el(
                  'button',
                  {
                    className: 'btn btn-danger',
                    attrs: { type: 'button' },
                    onClick: () => {
                      void (async () => {
                        try {
                          await api.withdrawCampaign(camp.campaignId, camp.revision, camp.editVersion);
                          state.notice = { kind: 'ok', text: `已紧急撤下 ${camp.campaignId} rev ${camp.revision}` };
                          await refreshAll(true);
                        } catch (err) {
                          handleError(err);
                        }
                      })();
                    },
                  },
                  ['再次点击确认紧急撤下'],
                )
              : el(
                  'button',
                  {
                    className: 'btn btn-danger',
                    attrs: { type: 'button' },
                    onClick: () => {
                      state.confirmWithdrawKey = key;
                      render();
                    },
                  },
                  ['紧急撤下'],
                )
            : null,
        ]),
      ]);
    });

    // Mini-Series 3..5 episode draft editor
    const df = state.draftForm;
    const campIdInput = el('input', {
      className: 'input',
      attrs: {
        type: 'text',
        value: df.campaignId,
        ...(df.revision !== undefined ? { readonly: 'true' } : {}),
      },
    });
    const campTitleInput = el('input', {
      className: 'input',
      attrs: { type: 'text', value: df.title, placeholder: '例如：海底光缆三夜专题' },
    });
    const firstNightInput = el('input', {
      className: 'input',
      attrs: { type: 'text', value: df.firstNightId, placeholder: 'YYYY-MM-DD' },
    });
    campIdInput.addEventListener('input', () => {
      df.campaignId = campIdInput.value;
    });
    campTitleInput.addEventListener('input', () => {
      df.title = campTitleInput.value;
    });
    firstNightInput.addEventListener('input', () => {
      df.firstNightId = firstNightInput.value;
    });

    const epBlocks = df.episodes.map((ep, idx) => {
      const itemSelect = el('select', { className: 'input' }, [
        el('option', { attrs: { value: '' } }, ['-- 选择已入库可播片源 --']),
        ...state.catalog.map((cat) =>
          el(
            'option',
            {
              attrs: {
                value: cat.itemId,
                ...(ep.itemId === cat.itemId ? { selected: 'true' } : {}),
              },
            },
            [`${cat.title} (${formatDurationLabel(cat.durationMs)} · ${cat.itemId})`],
          ),
        ),
      ]);
      const hashInput = el('input', {
        className: 'input input-mono',
        attrs: { type: 'text', value: ep.expectedContentHash, placeholder: '64位小写 SHA-256' },
      });
      const shortInput = el('input', {
        className: 'input',
        attrs: { type: 'text', value: ep.shortTitle, placeholder: `第 ${ep.episodeNo} 夜短标题` },
      });
      const qInput = el('input', {
        className: 'input',
        attrs: { type: 'text', value: ep.questionText, placeholder: '单集独立核心问题（绝不跨集依赖）' },
      });
      const evInput = el('input', {
        className: 'input',
        attrs: { type: 'text', value: ep.evidenceText, placeholder: '证据时间码/出处（多条用逗号分隔）' },
      });

      itemSelect.addEventListener('change', () => {
        ep.itemId = itemSelect.value;
        const matched = state.catalog.find((c) => c.itemId === itemSelect.value);
        if (matched) {
          ep.expectedContentHash = matched.assetSha256;
          hashInput.value = matched.assetSha256;
          if (!ep.shortTitle) {
            ep.shortTitle = matched.title.slice(0, 60);
            shortInput.value = ep.shortTitle;
          }
        }
      });
      hashInput.addEventListener('input', () => {
        ep.expectedContentHash = hashInput.value;
      });
      shortInput.addEventListener('input', () => {
        ep.shortTitle = shortInput.value;
      });
      qInput.addEventListener('input', () => {
        ep.questionText = qInput.value;
      });
      evInput.addEventListener('input', () => {
        ep.evidenceText = evInput.value;
      });

      return el('div', { className: 'ep-box' }, [
        el('strong', {}, [`第 ${idx + 1} 集`]),
        el('div', { className: 'grid-2' }, [
          el('div', {}, [el('label', { className: 'field-label' }, ['绑定片源']), itemSelect]),
          el('div', {}, [el('label', { className: 'field-label' }, ['期待 SHA-256']), hashInput]),
        ]),
        el('div', { className: 'grid-2' }, [
          el('div', {}, [el('label', { className: 'field-label' }, ['短标题']), shortInput]),
          el('div', {}, [el('label', { className: 'field-label' }, ['本集核心问题']), qInput]),
        ]),
        el('label', { className: 'field-label' }, ['核验依据 / 时间码']),
        evInput,
      ]);
    });

    const buildDraftPayload = () => {
      const episodes = df.episodes.map((ep, idx) => ({
        episodeNo: idx + 1,
        itemId: ep.itemId.trim(),
        expectedContentHash: ep.expectedContentHash.trim(),
        shortTitle: ep.shortTitle.trim(),
        questionText: ep.questionText.trim(),
        evidence: ep.evidenceText
          .split(/[\n,，]+/)
          .map((s) => s.trim())
          .filter(Boolean),
        ...(ep.recapText.trim() ? { recapText: ep.recapText.trim() } : {}),
      }));
      return {
        campaignId: df.campaignId.trim(),
        ...(df.revision !== undefined ? { revision: df.revision } : {}),
        ...(df.expectedEditVersion !== undefined ? { expectedEditVersion: df.expectedEditVersion } : {}),
        title: df.title.trim(),
        firstNightId: df.firstNightId.trim(),
        episodes,
      };
    };

    const preflightBox = state.preflightResult
      ? el('div', { className: `banner ${state.preflightResult.readyToPublish ? 'banner-ok' : 'banner-error'}` }, [
          state.preflightResult.readyToPublish
            ? `预检通过：${state.preflightResult.campaignId} rev ${state.preflightResult.revision} 可整套发布。`
            : `预检未通过：${state.preflightResult.issues.join('；')}`,
        ])
      : null;

    const catalogRows = state.catalog.map((item) =>
      el('div', { className: 'item-card' }, [
        el('div', { className: 'item-head' }, [
          el('strong', {}, [item.title]),
          el('span', { className: 'pill' }, [`${formatDurationLabel(item.durationMs)} · ${item.sourceKey}`]),
        ]),
        el('div', { className: 'muted small' }, [
          `itemId: ${item.itemId} | sha256: ${item.assetSha256.slice(0, 16)}...`,
        ]),
      ]),
    );

    const deliveryRows = state.deliveries.map((dlv) => {
      const confirming = state.confirmDeleteDeliveryId === dlv.deliveryId;
      return el('div', { className: 'item-card' }, [
        el('div', { className: 'item-head' }, [
          el('strong', {}, [`${dlv.manifest.title} (${dlv.deliveryId})`]),
          el('span', { className: `badge badge-${dlv.status}` }, [formatDeliveryStatusLabel(dlv.status)]),
        ]),
        el('div', { className: 'muted small' }, [
          `已收 ${dlv.receivedBytes}/${dlv.manifest.file_size_bytes} B${dlv.integratedLufs !== null ? ` | ${dlv.integratedLufs} LUFS / TP ${dlv.truePeakDbtp} dBTP` : ''}`,
        ]),
        dlv.errorMessage ? el('p', { className: 'error-text' }, [dlv.errorMessage]) : null,
        dlv.status !== 'committed' && dlv.status !== 'verifying'
          ? el('div', { className: 'row-actions' }, [
              confirming
                ? el(
                    'button',
                    {
                      className: 'btn btn-danger',
                      attrs: { type: 'button' },
                      onClick: () => {
                        void (async () => {
                          try {
                            await api.deleteDelivery(dlv.deliveryId);
                            state.notice = { kind: 'ok', text: `已清理投递记录 ${dlv.deliveryId}` };
                            await refreshAll(true);
                          } catch (err) {
                            handleError(err);
                          }
                        })();
                      },
                    },
                    ['确认删除残留文件'],
                  )
                : el(
                    'button',
                    {
                      className: 'btn btn-ghost',
                      attrs: { type: 'button' },
                      onClick: () => {
                        state.confirmDeleteDeliveryId = dlv.deliveryId;
                        render();
                      },
                    },
                    ['清理记录'],
                  ),
            ])
          : null,
      ]);
    });

    return el('section', { className: 'tab-grid' }, [
      el('section', { className: 'card' }, [
        el('h2', { className: 'card-title' }, ['今晚专题发行状态']),
        scheduleBanner,
      ]),
      el('section', { className: 'card' }, [
        el('div', { className: 'item-head' }, [
          el('h2', { className: 'card-title' }, [
            df.revision !== undefined
              ? `编排迷你专题周 (${df.campaignId} rev ${df.revision} · edit v${df.expectedEditVersion})`
              : '新建 3–5 集迷你专题周草稿',
          ]),
          el(
            'button',
            {
              className: 'btn btn-ghost',
              attrs: { type: 'button' },
              onClick: () => {
                state.draftForm = defaultDraftForm();
                state.preflightResult = null;
                render();
              },
            },
            ['重置为新草稿'],
          ),
        ]),
        el('div', { className: 'stack-md' }, [
          el('div', { className: 'grid-3' }, [
            el('div', {}, [el('label', { className: 'field-label' }, ['专题 ID']), campIdInput]),
            el('div', {}, [el('label', { className: 'field-label' }, ['专题标题']), campTitleInput]),
            el('div', {}, [el('label', { className: 'field-label' }, ['首播夜 (YYYY-MM-DD)']), firstNightInput]),
          ]),
          ...epBlocks,
          el('div', { className: 'row-actions wrap' }, [
            df.episodes.length < 5
              ? el(
                  'button',
                  {
                    className: 'btn btn-ghost',
                    attrs: { type: 'button' },
                    onClick: () => {
                      df.episodes.push({
                        episodeNo: df.episodes.length + 1,
                        itemId: '',
                        expectedContentHash: '',
                        shortTitle: '',
                        questionText: '',
                        evidenceText: '',
                        recapText: '',
                      });
                      render();
                    },
                  },
                  ['+ 加一集（最多 5 集）'],
                )
              : null,
            df.episodes.length > 3
              ? el(
                  'button',
                  {
                    className: 'btn btn-ghost',
                    attrs: { type: 'button' },
                    onClick: () => {
                      df.episodes.pop();
                      render();
                    },
                  },
                  ['- 减最后一集'],
                )
              : null,
            el(
              'button',
              {
                className: 'btn btn-secondary',
                attrs: { type: 'button' },
                onClick: () => {
                  const raw = buildDraftPayload();
                  const checked = validateCampaignDraftInput(raw);
                  if (!checked.ok) {
                    state.notice = { kind: 'error', text: checked.error };
                    render();
                    return;
                  }
                  void (async () => {
                    try {
                      const saved = await api.saveCampaignDraft(checked.data);
                      state.draftForm.revision = saved.revision;
                      state.draftForm.expectedEditVersion = saved.editVersion;
                      state.preflightResult = await api.preflightCampaign(
                        saved.campaignId,
                        saved.revision,
                      );
                      state.notice = {
                        kind: 'ok',
                        text: `草稿已保存 (${saved.campaignId} rev ${saved.revision}, edit v${saved.editVersion})`,
                      };
                      await refreshAll(true);
                    } catch (err) {
                      handleError(err);
                    }
                  })();
                },
              },
              ['保存草稿并预检'],
            ),
            df.revision !== undefined && df.expectedEditVersion !== undefined
              ? el(
                  'button',
                  {
                    className: 'btn btn-primary',
                    attrs: { type: 'button' },
                    onClick: () => {
                      void (async () => {
                        try {
                          const published = await api.publishCampaign(
                            df.campaignId.trim(),
                            df.revision!,
                            df.expectedEditVersion!,
                          );
                          state.notice = {
                            kind: 'ok',
                            text: `整套专题已发布：${published.title} (rev ${published.revision})`,
                          };
                          state.draftForm = defaultDraftForm();
                          state.preflightResult = null;
                          await refreshAll(true);
                        } catch (err) {
                          handleError(err);
                        }
                      })();
                    },
                  },
                  ['整套发布上屏'],
                )
              : null,
          ]),
          preflightBox,
        ]),
      ]),
      el('section', { className: 'card' }, [
        el('h2', { className: 'card-title' }, [`全部专题修订 (${state.campaigns.length})`]),
        campaignRows.length > 0
          ? el('div', { className: 'stack-md' }, campaignRows)
          : el('p', { className: 'muted' }, ['暂无专题修订。']),
      ]),
      el('section', { className: 'card' }, [
        el('h2', { className: 'card-title' }, [`外源投递记录 (${state.deliveries.length})`]),
        deliveryRows.length > 0
          ? el('div', { className: 'stack-md' }, deliveryRows)
          : el('p', { className: 'muted' }, ['暂无外源 HTTP 投递记录。']),
      ]),
      el('section', { className: 'card' }, [
        el('h2', { className: 'card-title' }, [`已授权可播片库 (${state.catalog.length})`]),
        catalogRows.length > 0
          ? el('div', { className: 'stack-sm' }, catalogRows)
          : el('p', { className: 'muted' }, ['可播片库为空。']),
      ]),
    ]);
  }

  function renderSettingsTab(): HTMLElement {
    const active = state.activeConfig;
    const draft = state.draftConfig;
    if (!active || !draft) {
      return el('section', { className: 'card' }, [el('p', { className: 'muted' }, ['正在加载配置...'])]);
    }

    const modeSelect = el('select', { className: 'input' }, [
      el(
        'option',
        {
          attrs: {
            value: 'beginner_all_review',
            ...(draft.review_policy.mode === 'beginner_all_review' ? { selected: 'true' } : {}),
          },
        },
        ['新手保护期全审 (beginner_all_review)'],
      ),
      el(
        'option',
        {
          attrs: {
            value: 'risk_tiered',
            ...(draft.review_policy.mode === 'risk_tiered' ? { selected: 'true' } : {}),
          },
        },
        ['按风险分层减审 (risk_tiered)'],
      ),
    ]);
    modeSelect.addEventListener('change', () => {
      draft.review_policy.mode = modeSelect.value as AdminConfig['review_policy']['mode'];
      state.diffPreview = null;
    });

    const cutoffInput = el('input', {
      className: 'input',
      attrs: { type: 'text', value: draft.review_policy.late_night_calm_cutoff_hour },
    });
    cutoffInput.addEventListener('input', () => {
      draft.review_policy.late_night_calm_cutoff_hour = cutoffInput.value.trim();
      state.diffPreview = null;
    });

    const budgetInput = el('input', {
      className: 'input',
      attrs: { type: 'number', min: '0', max: '10000', value: String(draft.budget_guard.monthly_api_cap_cny) },
    });
    budgetInput.addEventListener('input', () => {
      const n = Number(budgetInput.value);
      if (Number.isFinite(n)) {
        draft.budget_guard.monthly_api_cap_cny = n;
        state.diffPreview = null;
      }
    });

    const shelfToggle = el('input', {
      attrs: { type: 'checkbox', ...(draft.plugins.mini_series_shelf.enabled ? { checked: 'true' } : {}) },
    });
    shelfToggle.addEventListener('change', () => {
      draft.plugins.mini_series_shelf.enabled = shelfToggle.checked;
      state.diffPreview = null;
      render();
    });

    const hookToggle = el('input', {
      attrs: { type: 'checkbox', ...(draft.plugins.mini_series_post_episode_hook.enabled ? { checked: 'true' } : {}) },
    });
    hookToggle.addEventListener('change', () => {
      draft.plugins.mini_series_post_episode_hook.enabled = hookToggle.checked;
      state.diffPreview = null;
      render();
    });

    const recapToggle = el('input', {
      attrs: { type: 'checkbox', ...(draft.plugins.mini_series_optional_recap.enabled ? { checked: 'true' } : {}) },
    });
    recapToggle.addEventListener('change', () => {
      draft.plugins.mini_series_optional_recap.enabled = recapToggle.checked;
      state.diffPreview = null;
      render();
    });

    const softToggle = el('input', {
      attrs: { type: 'checkbox', ...(draft.plugins.mini_series_soft_slot.enabled ? { checked: 'true' } : {}) },
    });
    softToggle.addEventListener('change', () => {
      draft.plugins.mini_series_soft_slot.enabled = softToggle.checked;
      state.diffPreview = null;
      render();
    });

    const pluginMatrixRows = evaluatePluginMatrix(draft).map((row) =>
      el('div', { className: 'matrix-row' }, [
        el('div', {}, [el('strong', {}, [row.label])]),
        el('div', { className: 'matrix-states' }, [
          el('span', { className: 'pill' }, [`配置态：${row.configured ? '开' : '关'}`]),
          el('span', { className: `pill ${row.effective ? 'pill-ok' : ''}` }, [
            `电视生效态：${row.effective ? '生效' : '未生效'}`,
          ]),
        ]),
        el('div', { className: 'muted small' }, [row.reason]),
      ]),
    );

    const diffList = state.diffPreview
      ? el('div', { className: 'card card-sub' }, [
          el('h3', { className: 'card-subtitle' }, [
            `字段级 Diff 预览（基线 v${state.diffPreview.baseRevision}，共 ${state.diffPreview.entries.length} 项变更）`,
          ]),
          state.diffPreview.entries.length > 0
            ? el(
                'ul',
                { className: 'plain-list' },
                state.diffPreview.entries.map((d) =>
                  el('li', { className: 'small' }, [
                    `${d.path}: ${JSON.stringify(d.oldValue)} → ${JSON.stringify(d.newValue)}`,
                  ]),
                ),
              )
            : el('p', { className: 'muted small' }, ['当前配置与线上生效版本完全一致。']),
        ])
      : null;

    const historyItems = state.configHistory.map((rev) => {
      const isConfirming = state.confirmRollbackRev === rev.revision;
      return el('div', { className: 'item-card' }, [
        el('div', { className: 'item-head' }, [
          el('strong', {}, [
            `修订 v${rev.revision}${rev.rollbackFromRevision !== null ? `（回滚自 v${rev.rollbackFromRevision}）` : ''}`,
          ]),
          el('span', { className: `badge ${rev.isActive ? 'badge-published' : ''}` }, [
            rev.isActive ? '当前生效' : '历史版本',
          ]),
        ]),
        el('div', { className: 'muted small' }, [
          `变更字段数：${rev.diffSummary.length} | 模式：${rev.config.review_policy.mode} | 预算上限：¥${rev.config.budget_guard.monthly_api_cap_cny}`,
        ]),
        !rev.isActive
          ? el('div', { className: 'row-actions' }, [
              isConfirming
                ? el(
                    'button',
                    {
                      className: 'btn btn-danger',
                      attrs: { type: 'button' },
                      onClick: () => {
                        void (async () => {
                          try {
                            const rolled = await api.rollbackConfig(active.revision, rev.revision);
                            state.draftConfig = cloneConfig(rolled.config);
                            state.diffPreview = null;
                            state.notice = {
                              kind: 'ok',
                              text: `已回滚至 v${rev.revision}（写入新修订 v${rolled.revision}）`,
                            };
                            await refreshAll(true);
                          } catch (err) {
                            handleError(err);
                          }
                        })();
                      },
                    },
                    [`确认写入回滚新版本 (至 v${rev.revision})`],
                  )
                : el(
                    'button',
                    {
                      className: 'btn btn-ghost',
                      attrs: { type: 'button' },
                      onClick: () => {
                        state.confirmRollbackRev = rev.revision;
                        render();
                      },
                    },
                    [`回滚到 v${rev.revision}`],
                  ),
            ])
          : null,
      ]);
    });

    return el('section', { className: 'tab-grid' }, [
      el('section', { className: 'card' }, [
        el('h2', { className: 'card-title' }, [`审片策略与预算护栏（当前生效 v${active.revision}）`]),
        el('div', { className: 'stack-md' }, [
          el('div', { className: 'grid-3' }, [
            el('div', {}, [el('label', { className: 'field-label' }, ['审片模式']), modeSelect]),
            el('div', {}, [el('label', { className: 'field-label' }, ['夜间冷静截止时点']), cutoffInput]),
            el('div', {}, [el('label', { className: 'field-label' }, ['月度 API 预算红线 (元)']), budgetInput]),
          ]),
          el('div', { className: 'pill' }, [
            `反监控硬锁：${draft.privacy_and_telemetry.campaign_view_stats_scheme}（不可开启按片点击/观看统计）`,
          ]),
          el('div', { className: 'stack-sm' }, [
            el('label', { className: 'checkbox-row' }, [shelfToggle, el('span', {}, ['开启「今晚专题」首屏直入卡'])]),
            el('label', { className: 'checkbox-row' }, [hookToggle, el('span', {}, ['配置片尾已发行下集钩子 (Phase 3)'])]),
            el('label', { className: 'checkbox-row' }, [recapToggle, el('span', {}, ['配置 15 秒粤语前情入口 (Phase 3)'])]),
            el('label', { className: 'checkbox-row' }, [softToggle, el('span', {}, ['配置被动轮播软档期 (Phase 4+)'])]),
          ]),
        ]),
      ]),
      el('section', { className: 'card' }, [
        el('h2', { className: 'card-title' }, ['结构化插件三态矩阵（配置态 vs 电视生效态 vs 原因）']),
        el('div', { className: 'stack-sm' }, pluginMatrixRows),
        el('div', { className: 'row-actions wrap' }, [
          el(
            'button',
            {
              className: 'btn btn-secondary',
              attrs: { type: 'button' },
              onClick: () => {
                void (async () => {
                  try {
                    const diff = await api.diffConfig(draft);
                    state.diffPreview = { baseRevision: diff.baseRevision, entries: diff.diffSummary };
                    render();
                  } catch (err) {
                    handleError(err);
                  }
                })();
              },
            },
            ['预览字段级 Diff'],
          ),
          el(
            'button',
            {
              className: 'btn btn-primary',
              attrs: { type: 'button' },
              onClick: () => {
                void (async () => {
                  try {
                    const nextRev = await api.publishConfig(active.revision, draft);
                    state.draftConfig = cloneConfig(nextRev.config);
                    state.diffPreview = null;
                    state.notice = { kind: 'ok', text: `已发布配置新修订 v${nextRev.revision}` };
                    await refreshAll(true);
                  } catch (err) {
                    handleError(err);
                  }
                })();
              },
            },
            ['发布配置新修订'],
          ),
          el(
            'button',
            {
              className: 'btn btn-ghost',
              attrs: { type: 'button' },
              onClick: () => {
                state.draftConfig = cloneConfig(active.config);
                state.diffPreview = null;
                render();
              },
            },
            ['放弃未发布草稿'],
          ),
        ]),
        diffList,
      ]),
      el('section', { className: 'card' }, [
        el('h2', { className: 'card-title' }, [`配置历史与一键追加回滚 (${state.configHistory.length})`]),
        el('div', { className: 'stack-sm' }, historyItems),
      ]),
    ]);
  }

  function render(): void {
    clearEl(root!);
    if (!currentToken) {
      root!.appendChild(renderAuthGate());
      return;
    }

    const tabView =
      state.activeTab === 'todo'
        ? renderTodoTab()
        : state.activeTab === 'campaigns'
          ? renderCatalogAndCampaignsTab()
          : renderSettingsTab();

    root!.appendChild(
      el('div', { className: 'shell' }, [
        renderHeader(),
        state.notice
          ? el('div', { className: `banner banner-${state.notice.kind}` }, [state.notice.text])
          : null,
        el('main', { className: 'workspace' }, [tabView]),
      ]),
    );
  }

  if (currentToken) {
    void refreshAll(false);
  } else {
    render();
  }
}

mountApp();
