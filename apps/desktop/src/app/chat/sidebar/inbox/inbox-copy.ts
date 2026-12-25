import { type BundledLocale, useI18n } from '@/i18n'
import { redesignCopy } from '@/i18n/redesign-copy'

export interface InboxCopy {
  allChats: string
  clearSelection: string
  failed: string
  finished: string
  /** Undo's toast after a prompt asked for a project. */
  movedTo: (project: string) => string
  /** With `previous7Days`, `today` and `yesterday`: the day headings, keyed by `DayGroup`. */
  older: string
  previous7Days: string
  project: string
  /** The row menu's way into picking several chats. */
  select: string
  /** The strip's count. Where the verb beside it is long the number comes first, and only the words are cut. */
  selected: (count: number) => string
  showProject: string
  today: string
  yesterday: string
}

const COPY: Record<BundledLocale, InboxCopy> = {
  en: {
    allChats: 'Show all chats',
    failed: 'Failed',
    finished: 'Finished',
    movedTo: name => `Moved to ${name}.`,
    project: 'Project',
    showProject: 'Show project',
    today: 'Today',
    yesterday: 'Yesterday',
    previous7Days: 'Previous 7 days',
    older: 'Older',
    select: 'Select',
    selected: count => `${count} selected`,
    clearSelection: 'Clear selection'
  },
  de: {
    allChats: 'Alle Chats anzeigen',
    failed: 'Fehlgeschlagen',
    finished: 'Fertig',
    movedTo: name => `Nach ${name} verschoben.`,
    project: 'Projekt',
    showProject: 'Projekt anzeigen',
    today: 'Heute',
    yesterday: 'Gestern',
    previous7Days: 'Letzte 7 Tage',
    older: 'Älter',
    select: 'Auswählen',
    selected: count => `${count} ausgewählt`,
    clearSelection: 'Auswahl aufheben'
  },
  fr: {
    allChats: 'Afficher tous les chats',
    failed: 'Échec',
    finished: 'Terminé',
    movedTo: name => `Déplacé vers ${name}.`,
    project: 'Projet',
    showProject: 'Afficher le projet',
    today: 'Aujourd’hui',
    yesterday: 'Hier',
    previous7Days: '7 derniers jours',
    older: 'Plus anciens',
    select: 'Sélectionner',
    selected: count => `${count} ${count < 2 ? 'sélectionné' : 'sélectionnés'}`,
    clearSelection: 'Effacer la sélection'
  },
  es: {
    allChats: 'Mostrar todos los chats',
    failed: 'Error',
    finished: 'Terminado',
    movedTo: name => `Movido a ${name}.`,
    project: 'Proyecto',
    showProject: 'Mostrar proyecto',
    today: 'Hoy',
    yesterday: 'Ayer',
    previous7Days: 'Últimos 7 días',
    older: 'Anteriores',
    select: 'Seleccionar',
    selected: count => `${count} ${count === 1 ? 'seleccionado' : 'seleccionados'}`,
    clearSelection: 'Quitar la selección'
  },
  ja: {
    allChats: 'すべてのチャットを表示',
    failed: '失敗',
    finished: '完了',
    movedTo: name => `${name} に移動しました。`,
    project: 'プロジェクト',
    showProject: 'プロジェクトを表示',
    today: '今日',
    yesterday: '昨日',
    previous7Days: '過去 7 日間',
    older: 'それ以前',
    select: '選択',
    selected: count => `${count} 件を選択中`,
    clearSelection: '選択を解除'
  },
  zh: {
    allChats: '显示所有聊天',
    failed: '失败',
    finished: '已完成',
    movedTo: name => `已移至 ${name}。`,
    project: '项目',
    showProject: '显示项目',
    today: '今天',
    yesterday: '昨天',
    previous7Days: '过去 7 天',
    older: '更早',
    select: '选择',
    selected: count => `已选择 ${count} 个`,
    clearSelection: '清除选择'
  },
  'zh-hant': {
    allChats: '顯示所有聊天',
    failed: '失敗',
    finished: '已完成',
    movedTo: name => `已移至 ${name}。`,
    project: '專案',
    showProject: '顯示專案',
    today: '今天',
    yesterday: '昨天',
    previous7Days: '過去 7 天',
    older: '更早',
    select: '選取',
    selected: count => `已選取 ${count} 個`,
    clearSelection: '清除選取'
  },
  ar: {
    allChats: 'عرض كل المحادثات',
    failed: 'فشل',
    finished: 'اكتمل',
    movedTo: name => `نُقلت إلى ${name}.`,
    project: 'المشروع',
    showProject: 'عرض المشروع',
    today: 'اليوم',
    yesterday: 'أمس',
    previous7Days: 'آخر 7 أيام',
    older: 'أقدم',
    select: 'تحديد',
    selected: count => `المحدد: ${count}`,
    clearSelection: 'إلغاء التحديد'
  },
  ru: {
    allChats: 'Показать все чаты',
    failed: 'Ошибка',
    finished: 'Готово',
    movedTo: name => `Перемещено в ${name}.`,
    project: 'Проект',
    showProject: 'Показать проект',
    today: 'Сегодня',
    yesterday: 'Вчера',
    previous7Days: 'Предыдущие 7 дней',
    older: 'Ранее',
    select: 'Выбрать',
    selected: count => `Выбрано: ${count}`,
    clearSelection: 'Снять выделение'
  }
}

export const resolveInboxCopy = redesignCopy('chatInbox', COPY)

export function useInboxCopy(): InboxCopy {
  return resolveInboxCopy(useI18n().locale)
}
