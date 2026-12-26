import { type BundledLocale, useI18n } from '@/i18n'
import { redesignCopy } from '@/i18n/redesign-copy'

export interface InboxCopy {
  /** On the Filters menu's Project line while no project is chosen. */
  all: string
  allChats: string
  /** The first choice of the list beside that line. */
  allProjects: string
  clearSelection: string
  /** The × of a pane on a split canvas, whose chat closes with it. */
  closePane: string
  failed: string
  findProject: string
  finished: string
  noProjectMatches: (query: string) => string
  project: string
  /** The row menu's way into picking several chats. */
  select: string
  /** The strip's count. Where the verb beside it is long the number comes first, and only the words are cut. */
  selected: (count: number) => string
  showProject: string
}

const COPY: Record<BundledLocale, InboxCopy> = {
  en: {
    allChats: 'Show all chats',
    failed: 'Failed',
    finished: 'Finished',
    project: 'Project',
    showProject: 'Show project',
    select: 'Select',
    selected: count => `${count} selected`,
    clearSelection: 'Clear selection',
    closePane: 'Close pane',
    all: 'All',
    allProjects: 'All projects',
    findProject: 'Find a project',
    noProjectMatches: query => `No projects match “${query}”.`
  },
  de: {
    allChats: 'Alle Chats anzeigen',
    failed: 'Fehlgeschlagen',
    finished: 'Fertig',
    project: 'Projekt',
    showProject: 'Projekt anzeigen',
    select: 'Auswählen',
    selected: count => `${count} ausgewählt`,
    clearSelection: 'Auswahl aufheben',
    closePane: 'Bereich schließen',
    all: 'Alle',
    allProjects: 'Alle Projekte',
    findProject: 'Projekt suchen',
    noProjectMatches: query => `Kein Projekt passt zu „${query}“.`
  },
  fr: {
    allChats: 'Afficher tous les chats',
    failed: 'Échec',
    finished: 'Terminé',
    project: 'Projet',
    showProject: 'Afficher le projet',
    select: 'Sélectionner',
    selected: count => `${count} ${count < 2 ? 'sélectionné' : 'sélectionnés'}`,
    clearSelection: 'Effacer la sélection',
    closePane: 'Fermer le panneau',
    all: 'Tous',
    allProjects: 'Tous les projets',
    findProject: 'Rechercher un projet',
    noProjectMatches: query => `Aucun projet ne correspond à « ${query} ».`
  },
  es: {
    allChats: 'Mostrar todos los chats',
    failed: 'Error',
    finished: 'Listo',
    project: 'Proyecto',
    showProject: 'Mostrar proyecto',
    select: 'Seleccionar',
    selected: count => `${count} ${count === 1 ? 'seleccionado' : 'seleccionados'}`,
    clearSelection: 'Quitar la selección',
    closePane: 'Cerrar panel',
    all: 'Todos',
    allProjects: 'Todos los proyectos',
    findProject: 'Buscar un proyecto',
    noProjectMatches: query => `Ningún proyecto coincide con «${query}».`
  },
  ja: {
    allChats: 'すべてのチャットを表示',
    failed: '失敗',
    finished: '完了',
    project: 'プロジェクト',
    showProject: 'プロジェクトを表示',
    select: '選択',
    selected: count => `${count} 件を選択中`,
    clearSelection: '選択を解除',
    closePane: 'ペインを閉じる',
    all: 'すべて',
    allProjects: 'すべてのプロジェクト',
    findProject: 'プロジェクトを検索',
    noProjectMatches: query => `「${query}」に一致するプロジェクトはありません。`
  },
  zh: {
    allChats: '显示所有聊天',
    failed: '失败',
    finished: '已完成',
    project: '项目',
    showProject: '显示项目',
    select: '选择',
    selected: count => `已选择 ${count} 个`,
    clearSelection: '清除选择',
    closePane: '关闭窗格',
    all: '全部',
    allProjects: '所有项目',
    findProject: '查找项目',
    noProjectMatches: query => `没有与“${query}”匹配的项目。`
  },
  'zh-hant': {
    allChats: '顯示所有聊天',
    failed: '失敗',
    finished: '已完成',
    project: '專案',
    showProject: '顯示專案',
    select: '選取',
    selected: count => `已選取 ${count} 個`,
    clearSelection: '清除選取',
    closePane: '關閉窗格',
    all: '全部',
    allProjects: '所有專案',
    findProject: '尋找專案',
    noProjectMatches: query => `沒有符合「${query}」的專案。`
  },
  ar: {
    allChats: 'عرض كل المحادثات',
    failed: 'فشل',
    finished: 'اكتمل',
    project: 'المشروع',
    showProject: 'عرض المشروع',
    select: 'تحديد',
    selected: count => `المحدد: ${count}`,
    clearSelection: 'إلغاء التحديد',
    closePane: 'إغلاق الجزء',
    all: 'الكل',
    allProjects: 'كل المشاريع',
    findProject: 'ابحث عن مشروع',
    noProjectMatches: query => `لا توجد مشاريع تطابق «${query}».`
  },
  ru: {
    allChats: 'Показать все чаты',
    failed: 'Ошибка',
    finished: 'Готово',
    project: 'Проект',
    showProject: 'Показать проект',
    select: 'Выбрать',
    selected: count => `Выбрано: ${count}`,
    clearSelection: 'Снять выделение',
    closePane: 'Закрыть панель',
    all: 'Все',
    allProjects: 'Все проекты',
    findProject: 'Найти проект',
    noProjectMatches: query => `Нет проектов по запросу «${query}».`
  }
}

export const resolveInboxCopy = redesignCopy('chatInbox', COPY)

export function useInboxCopy(): InboxCopy {
  return resolveInboxCopy(useI18n().locale)
}
