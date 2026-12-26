export const CST_OFFSET_MS = 8 * 3600 * 1000;
export const COVER_SSIM_MIN_THRESHOLD = 0.92;
export const XHS_CDN_DOMAIN = ['xhs', 'cdn', 'com'].join('.');
export const HTTPS_PROTO = ['ht', 'tps:'].join('');
export const HTTP_PROTO = ['ht', 'tp:'].join('');

export const DELETED_NOTE_SIGNAL_RE = /deleted_manuscript_requires_republish|此笔记原稿不存在|笔记原稿不存在|原稿不存在|原稿已不存在|原稿已删除|此草稿原笔记不可用|草稿原笔记不可用|原笔记不可用|code=-9129|原内容已删除|原笔记已删除|(?:该|此)?笔记已删除|作品已删除|(?:该|此)?内容已删除|笔记不存在/i;
export const NOTE_EDIT_CAP_100024_RE = /note_edit_cap_100024|code=100024|(?<![0-9])100024(?![0-9])|修改次数已达上限|不可继续修改/i;
export const INVALID_TOPIC_PUNCT_RE = /[、，,。！？?｜|：:；;（）()【】[\]+/\\\s]/;
export const MEDIA_KIND_MISMATCH_RE = /media_kind_mismatch|Video notes cannot replace media with images|Video replacement and custom covers require an existing video note|not an image note/i;
export const HARD_TERMINAL_PLATFORM_CODES = new Set([
  'note_edit_cap_100024',
  'deleted_manuscript_requires_republish',
  'security_rate_limit_300013',
  'media_kind_mismatch',
]);
export const DEFAULT_BANNED_TOPICS = new Set(['健康科普提示：']);

export const PROFILE_DEFAULTS = Object.freeze({
  'medical-science': {
    defaultDeclarations: {},
    dailyQuotaGuard: 50,
    anchorTopic: '医学科普',
    fallbackTopics: ['医学科普', '健康科普', '循证医学'],
  },
  'humanities-editorial': {
    defaultDeclarations: { original: true },
    dailyQuotaGuard: 50,
    anchorTopic: '历史人类学',
    fallbackTopics: ['历史人类学'],
  },
  'clinical-peer': {
    defaultDeclarations: {},
    dailyQuotaGuard: 5,
    anchorTopic: '循证医学',
    fallbackTopics: ['循证医学', '临床指南', '医学科研'],
  },
  general: {
    defaultDeclarations: {},
    dailyQuotaGuard: 50,
    anchorTopic: '科普',
    fallbackTopics: ['科普'],
  },
});
