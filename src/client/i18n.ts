/**
 * Plugin copy, registered with the Client locale service.
 *
 * The dictionaries are registered in `apply` and the browser receives the
 * framework `t` seat because its slot registration declares `locale`. Copy is
 * therefore resolved against the language the operator selected in DSH, not the
 * browser language, and a language switch re-renders the tree without a reload.
 *
 * Dictionaries are flat strings with `{name}` placeholders — the locale
 * service's own shape. {@link messagesFrom} turns one bound `t` into the
 * function-shaped {@link Messages} face the derivations take, so plural and
 * parameterized copy stays typed and testable without dragging the locale
 * runtime into `select.ts`.
 *
 * Both of those are derived from {@link EN_DICT} rather than restated: the key
 * list comes from the dictionary, and which keys interpolate comes from their
 * templates. A new string is therefore added in two places — this dictionary and
 * {@link ZH_DICT} — instead of four.
 */
import type { RelativeTimeUnit } from '@deepseek-ai/dsh-client-ui-primitives'
import type { TranslateNS } from '@deepseek-ai/dsh-client-ui-slots'

/** Time buckets the rows date themselves with, coarsest last. */
export type TimeBucket = RelativeTimeUnit

/** Namespace this plugin owns in the Client locale registry. */
export const LOCALE_NS = 'workspaceOrganize'

/**
 * Every string this plugin renders, as the locale service stores it.
 *
 * This dictionary is the vocabulary's source of truth: {@link Messages} and
 * {@link messagesFrom} are derived from its keys and its templates, and
 * {@link ZH_DICT} is checked against those keys at compile time.
 */
export const EN_DICT = {
  // Header
  organizeTitle: 'Workspaces',
  addWorkspace: 'Add workspace',
  addWorkspaceFailed: 'Could not add the workspace',
  directoryPickerUnavailable: 'The directory picker cannot be opened in this environment',
  viewOptions: 'View options',
  expandAll: 'Expand all',
  collapseAll: 'Collapse all',
  savePending: 'Saving changes',
  saveFailed: 'The last change was not saved',
  saveFailedHint: '. Click to retry',
  saveConflict: 'Groups and order were updated in another page. The latest version is loaded; retry the previous action',
  retrySave: 'Retry save',
  loadFailed: 'Could not load groups and order',
  search: 'Search sessions',
  closeSearch: 'Close search',
  newWorkspaceGroup: 'New workspace group',
  newSessionGroup: 'New session group',
  newChildWorkspaceGroup: 'New child workspace group',
  newChildSessionGroup: 'New child session group',
  workspaceGroupMove: 'Move to workspace group',
  workspaceGroupRemove: 'Remove from workspace group',
  sessionGroupMove: 'Move to session group',
  sessionGroupRemove: 'Remove from session group',
  moveSessionWorkspaceMenu: 'Move to workspace',
  open: 'Open',
  openFailed: 'Could not open in application',
  // Session deletion
  deleteSessionTitle: 'Delete session',
  deleteSessionTarget: 'Session: {title}.',
  deleteSessionBody: 'This permanently deletes the session and cannot be undone. The workspace directory, Git worktrees, and branches are not deleted',
  deleteSessionChildBody: 'This permanently deletes the session and its {count} descendant session (a subagent or side session); it cannot be undone. The workspace directory, Git worktrees, and branches are not deleted',
  deleteSessionChildrenBody: 'This permanently deletes the session and its {count} descendant sessions (subagents or side sessions); it cannot be undone. The workspace directory, Git worktrees, and branches are not deleted',
  deleteSessionAction: 'Delete permanently',
  deleteSessionMenu: 'Delete session',
  sessionPreviewFailed: 'Could not get the deletion details',
  // Group/workspace deletion and rename
  deleteGroup: 'Delete group',
  deleteGroupBody: 'Delete the group “{title}”. Its subgroups, workspaces, and sessions move up to the same position under its parent; nothing inside is deleted',
  deleteGroupAction: 'Delete group',
  deleteWorkspace: 'Delete workspace',
  deleteWorkspaceTarget: 'Workspace: {title}.',
  deleteWorkspacePath: 'Path: {path}.',
  deleteWorkspaceBody: 'The workspace is removed from DSH, and the session groups inside it are cleared. Its sessions move to the top level of the sidebar and are marked “Unassigned”; they are not deleted',
  renameGroup: 'Rename group',
  renameWorkspace: 'Rename workspace',
  renameSession: 'Rename session',
  workspaceMenu: 'Workspace menu',
  groupMenu: 'Group menu',
  sessionMenu: 'Session menu',
  // Workspace move confirmation
  moveSessionWorkspaceTitle: 'Move session to workspace',
  moveSessionSourceLabel: 'Session',
  moveSessionFromLabel: 'From workspace',
  moveSessionToLabel: 'To workspace',
  moveSessionGroupLabel: 'Target group',
  moveSessionPositionLabel: 'Insert position',
  moveSessionWorkspacePositionValue: 'position {count}',
  moveSessionAction: 'Move session',
  ungroupedTarget: 'Ungrouped',
  unassigned: 'Unassigned',
  moveTreeWriteFailed: 'The session moved to the target workspace, but its new position was not saved. It is shown as ungrouped under the target workspace for now',
  moveTargetMissing: 'The session moved to the target workspace, but the intended group no longer exists. It is now shown as ungrouped under the target workspace',
  // Required fields and operation feedback
  nameGroupRequired: 'Enter a group name',
  nameWorkspaceRequired: 'Enter a workspace name',
  nameSessionRequired: 'Enter a session name',
  detailSeparator: ': ',
  clauseSeparator: '; ',
  errorSessionMissing: 'The session no longer exists. It may have been deleted from another page',
  errorWorkspaceMissing: 'The workspace no longer exists. It may have been deleted from another page',
  errorDeletePreviewExpired: 'The deletion confirmation has expired. Cancel and choose Delete session again',
  errorSubagentMoveUnsupported: 'Subagent sessions cannot be moved to another workspace',
  errorSideMoveUnsupported: 'Side sessions cannot be moved to another workspace',
  // List
  loading: 'Loading',
  newSession: 'New session in this workspace',
  blankSession: 'New Session',
  untitled: 'Untitled',
  defaultWorkspace: 'Default workspace',
  // Statuses
  statusApproval: 'Approval',
  statusPlanReview: 'Plan review',
  statusQuestion: 'Answer',
  // Dialogs
  cancel: 'Cancel',
  ok: 'OK',
  working: 'Working',
  close: 'Close',
  nameGroup: 'Group name',
  nameWorkspace: 'Workspace name',
  nameSession: 'Session name',
  // Time buckets
  timeNow: 'now',
  timeMinutes: '{count}min',
  timeHours: '{count}h',
  timeDays: '{count}d',
  timeMonths: '{count}mo',
  timeYears: '{count}y',
} as const

/** The same keys, in Chinese. */
export const ZH_DICT: Record<keyof typeof EN_DICT, string> = {
  organizeTitle: '工作区',
  addWorkspace: '添加工作区',
  addWorkspaceFailed: '无法添加工作区',
  directoryPickerUnavailable: '当前环境无法打开目录选择器',
  viewOptions: '视图选项',
  expandAll: '展开全部',
  collapseAll: '折叠全部',
  savePending: '正在保存修改',
  saveFailed: '上次修改未能保存',
  saveFailedHint: '，点击重试',
  saveConflict: '分组与排序已在其他页面更新，已载入最新内容。请重试刚才的操作',
  retrySave: '重试保存',
  loadFailed: '无法加载分组与排序',
  search: '搜索会话',
  closeSearch: '关闭搜索',
  newWorkspaceGroup: '新建工作区分组',
  newSessionGroup: '新建会话分组',
  newChildWorkspaceGroup: '新建子工作区分组',
  newChildSessionGroup: '新建子会话分组',
  workspaceGroupMove: '移入工作区分组',
  workspaceGroupRemove: '移出工作区分组',
  sessionGroupMove: '移入会话分组',
  sessionGroupRemove: '移出会话分组',
  moveSessionWorkspaceMenu: '迁移到工作区',
  open: '打开',
  openFailed: '无法在应用中打开',
  deleteSessionTitle: '删除会话',
  deleteSessionTarget: '会话：{title}。',
  deleteSessionBody: '将永久删除该会话，且不可恢复。工作区目录、Git worktree 和分支不会被删除',
  deleteSessionChildBody: '将永久删除该会话及其 {count} 个附属会话（子智能体或侧边会话），且不可恢复。工作区目录、Git worktree 和分支不会被删除',
  deleteSessionChildrenBody: '将永久删除该会话及其 {count} 个附属会话（子智能体或侧边会话），且不可恢复。工作区目录、Git worktree 和分支不会被删除',
  deleteSessionAction: '永久删除',
  deleteSessionMenu: '删除会话',
  sessionPreviewFailed: '无法获取删除确认信息',
  deleteGroup: '删除分组',
  deleteGroupBody: '将删除分组“{title}”。其中的子分组、工作区或会话会移到上一级原位置，不会被删除',
  deleteGroupAction: '删除分组',
  deleteWorkspace: '删除工作区',
  deleteWorkspaceTarget: '工作区：{title}。',
  deleteWorkspacePath: '路径：{path}。',
  deleteWorkspaceBody: '将从 DSH 移除该工作区，并清理其中的会话分组。原有会话会移到侧栏顶层并标记为“未归属”，不会被删除',
  renameGroup: '重命名分组',
  renameWorkspace: '重命名工作区',
  renameSession: '重命名会话',
  workspaceMenu: '工作区菜单',
  groupMenu: '分组菜单',
  sessionMenu: '会话菜单',
  moveSessionWorkspaceTitle: '迁移会话到工作区',
  moveSessionSourceLabel: '会话',
  moveSessionFromLabel: '原工作区',
  moveSessionToLabel: '目标工作区',
  moveSessionGroupLabel: '目标分组',
  moveSessionPositionLabel: '插入位置',
  moveSessionWorkspacePositionValue: '第 {count} 个位置',
  moveSessionAction: '迁移会话',
  ungroupedTarget: '未分组',
  unassigned: '未归属',
  moveTreeWriteFailed: '会话已迁移到目标工作区，但未能保存新的位置；暂在目标工作区下按“未分组”显示',
  moveTargetMissing: '会话已迁移到目标工作区，但原定分组已不存在；现按“未分组”显示',
  nameGroupRequired: '请输入分组名称',
  nameWorkspaceRequired: '请输入工作区名称',
  nameSessionRequired: '请输入会话名称',
  detailSeparator: '：',
  clauseSeparator: '；',
  errorSessionMissing: '会话已不存在，可能已在其他页面被删除',
  errorWorkspaceMissing: '工作区已不存在，可能已在其他页面被删除',
  errorDeletePreviewExpired: '删除确认已失效，请取消后重新选择“删除会话”',
  errorSubagentMoveUnsupported: '子智能体会话不能迁移到其他工作区',
  errorSideMoveUnsupported: '侧边会话不能迁移到其他工作区',
  loading: '加载中',
  newSession: '在此工作区新建会话',
  blankSession: '新会话',
  untitled: '未命名',
  defaultWorkspace: '默认工作区',
  statusApproval: '待审批',
  statusPlanReview: '计划待审',
  statusQuestion: '待回答',
  cancel: '取消',
  ok: '确定',
  working: '处理中',
  close: '关闭',
  nameGroup: '分组名称',
  nameWorkspace: '工作区名称',
  nameSession: '会话名称',
  timeNow: '刚刚',
  timeMinutes: '{count}分钟',
  timeHours: '{count}小时',
  timeDays: '{count}天',
  timeMonths: '{count}个月',
  timeYears: '{count}年',
}

declare module '@deepseek-ai/dsh-client-ui-slots' {
  interface LocaleNamespaceMap {
    /** The grouped browser's copy. */
    workspaceOrganize: keyof typeof EN_DICT
  }
}

/**
 * Dictionary keys whose template interpolates, read off the templates themselves
 * so a key added to {@link EN_DICT} cannot be forgotten here.
 */
type InterpolatedKey = {
  [K in keyof typeof EN_DICT]: typeof EN_DICT[K] extends `${string}{${string}}${string}` ? K : never
}[keyof typeof EN_DICT]

/** The interpolated keys that take a string `{title}` or `{path}`. */
type NamedKey = {
  [K in InterpolatedKey]: typeof EN_DICT[K] extends `${string}{title}${string}`
    ? K
    : typeof EN_DICT[K] extends `${string}{path}${string}`
      ? K
      : never
}[InterpolatedKey]

/** The interpolated keys that take a numeric `{count}`. */
type CountKey = Exclude<InterpolatedKey, NamedKey>

/** Every string this plugin renders, with the interpolation already applied. */
export type Messages = {
  readonly [K in Exclude<keyof typeof EN_DICT, InterpolatedKey>]: string
} & {
  readonly [K in CountKey]: (count: number) => string
} & {
  readonly [K in NamedKey]: (value: string) => string
}

/**
 * Resolve every message through one bound translate function.
 *
 * Called on each render rather than memoized: the bound function keeps a stable
 * identity across an active-locale switch, so a `useMemo` on it would keep the
 * previous language. The split between a plain string and a function follows the
 * rule {@link Messages} states: a template that interpolates becomes a function,
 * because substituting here would freeze one argument into every later call.
 * @param t - the namespace-bound translate seat the slot injects.
 * @returns the string face the derivations and components consume.
 */
export function messagesFrom(t: TranslateNS<typeof LOCALE_NS>): Messages {
  const out: Record<string, string | ((argument: number | string) => string)> = {}
  for (const key of Object.keys(EN_DICT) as (keyof typeof EN_DICT)[]) {
    const template: string = EN_DICT[key]
    out[key] = template.includes('{')
      ? (argument: number | string) => t(key, { count: argument, title: argument, path: argument })
      : t(key)
  }
  return out as unknown as Messages
}
