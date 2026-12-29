import { type BundledLocale, useI18n } from '@/i18n'
import { redesignCopy } from '@/i18n/redesign-copy'

type Count = (count: number) => string

export interface InboxCopy {
  oneList: string
  settle: string
  reopen: string
  settled: string
  finished: string
  undo: string
  allProjects: string
  findProject: string
  select: string
  done: string
  showProject: string
  selected: Count
  settledOne: (title: string) => string
  settledChats: Count
  reopenedChats: Count
  busy: Count
  pinned: Count
  changed: Count
  settleFailed: Count
  reopenFailed: Count
  unconfirmed: Count
}

const COPY: Record<BundledLocale, InboxCopy> = {
  en: {
    oneList: 'One list of chats',
    settle: 'Settle',
    reopen: 'Reopen',
    settled: 'Settled',
    finished: 'Finished',
    undo: 'Undo',
    allProjects: 'All projects',
    findProject: 'Find a project',
    select: 'Select chats',
    done: 'Clear selection',
    showProject: 'Show project',
    selected: count => `${count} selected`,
    settledOne: title => `Settled “${title}”.`,
    settledChats: count => `Settled ${count} ${count === 1 ? 'chat' : 'chats'}.`,
    reopenedChats: count => `Reopened ${count} ${count === 1 ? 'chat' : 'chats'}.`,
    busy: count => `${count} still running or waiting for you.`,
    pinned: count => `${count} pinned, left as is.`,
    changed: count => `${count} changed since, left as is.`,
    settleFailed: count => `${count} could not be settled. Try again.`,
    reopenFailed: count => `${count} could not be reopened. Try again.`,
    unconfirmed: count => `No answer for ${count}. Check the list before you try again.`
  },
  de: {
    oneList: 'Eine Chatliste',
    settle: 'Abschließen',
    reopen: 'Wieder öffnen',
    settled: 'Abgeschlossen',
    finished: 'Fertig',
    undo: 'Rückgängig',
    allProjects: 'Alle Projekte',
    findProject: 'Projekt suchen',
    select: 'Chats auswählen',
    done: 'Auswahl aufheben',
    showProject: 'Projekt anzeigen',
    selected: count => `${count} ausgewählt`,
    settledOne: title => `„${title}“ abgeschlossen.`,
    settledChats: count => `Abgeschlossene Chats: ${count}.`,
    reopenedChats: count => `Wieder geöffnete Chats: ${count}.`,
    busy: count => `Laufen noch oder warten auf dich: ${count}.`,
    pinned: count => `Angeheftet, unverändert: ${count}.`,
    changed: count => `Inzwischen geändert, so belassen: ${count}.`,
    settleFailed: count => `Nicht abgeschlossen: ${count}. Versuche es erneut.`,
    reopenFailed: count => `Nicht wieder geöffnet: ${count}. Versuche es erneut.`,
    unconfirmed: count => `Keine Antwort für: ${count}. Prüfe die Liste, bevor du es erneut versuchst.`
  },
  fr: {
    oneList: 'Une seule liste de discussions',
    settle: 'Classer',
    reopen: 'Rouvrir',
    settled: 'Classés',
    finished: 'Terminé',
    undo: 'Annuler',
    allProjects: 'Tous les projets',
    findProject: 'Rechercher un projet',
    select: 'Sélectionner des chats',
    done: 'Effacer la sélection',
    showProject: 'Afficher le projet',
    selected: count => `${count} ${count < 2 ? 'sélectionné' : 'sélectionnés'}`,
    settledOne: title => `« ${title} » classé.`,
    settledChats: count => `Chats classés : ${count}.`,
    reopenedChats: count => `Chats rouverts : ${count}.`,
    busy: count => `Encore en cours ou en attente de votre réponse : ${count}.`,
    pinned: count => `Épinglés, laissés tels quels : ${count}.`,
    changed: count => `Modifiés entre-temps, laissés tels quels : ${count}.`,
    settleFailed: count => `Échecs du classement : ${count}. Réessayez.`,
    reopenFailed: count => `Échecs de la réouverture : ${count}. Réessayez.`,
    unconfirmed: count => `Sans réponse : ${count}. Vérifiez la liste avant de réessayer.`
  },
  es: {
    oneList: 'Una sola lista de chats',
    settle: 'Dar por terminado',
    reopen: 'Reabrir',
    settled: 'Terminados',
    finished: 'Listo',
    undo: 'Deshacer',
    allProjects: 'Todos los proyectos',
    findProject: 'Buscar un proyecto',
    select: 'Seleccionar chats',
    done: 'Quitar la selección',
    showProject: 'Mostrar proyecto',
    selected: count => `${count} ${count === 1 ? 'seleccionado' : 'seleccionados'}`,
    settledOne: title => `«${title}» terminado.`,
    settledChats: count => `Chats terminados: ${count}.`,
    reopenedChats: count => `Chats reabiertos: ${count}.`,
    busy: count => `Aún en curso o a la espera de tu respuesta: ${count}.`,
    pinned: count => `Fijados, sin cambios: ${count}.`,
    changed: count => `Modificados entretanto, se dejaron como están: ${count}.`,
    settleFailed: count => `No se pudieron terminar: ${count}. Inténtalo de nuevo.`,
    reopenFailed: count => `No se pudieron reabrir: ${count}. Inténtalo de nuevo.`,
    unconfirmed: count => `Sin respuesta: ${count}. Revisa la lista antes de volver a intentarlo.`
  },
  ja: {
    oneList: 'チャットを1つのリストに',
    settle: '対応済みにする',
    reopen: '再開',
    settled: '対応済み',
    finished: '完了',
    undo: '元に戻す',
    allProjects: 'すべてのプロジェクト',
    findProject: 'プロジェクトを検索',
    select: 'チャットを選択',
    done: '選択を解除',
    showProject: 'プロジェクトを表示',
    selected: count => `${count} 件を選択中`,
    settledOne: title => `「${title}」を対応済みにしました。`,
    settledChats: count => `チャット ${count} 件を対応済みにしました。`,
    reopenedChats: count => `チャット ${count} 件を再開しました。`,
    busy: count => `実行中または回答待ち: ${count} 件。`,
    pinned: count => `ピン留めのため変更なし: ${count} 件。`,
    changed: count => `その後に変更があったため、そのままにしました: ${count} 件。`,
    settleFailed: count => `対応済みにできませんでした: ${count} 件。もう一度お試しください。`,
    reopenFailed: count => `再開できませんでした: ${count} 件。もう一度お試しください。`,
    unconfirmed: count => `応答なし: ${count} 件。もう一度試す前にリストを確認してください。`
  },
  zh: {
    oneList: '单一对话列表',
    settle: '标为已处理',
    reopen: '重新打开',
    settled: '已处理',
    finished: '已完成',
    undo: '撤销',
    allProjects: '所有项目',
    findProject: '查找项目',
    select: '选择对话',
    done: '清除选择',
    showProject: '显示项目',
    selected: count => `已选择 ${count} 个`,
    settledOne: title => `已将“${title}”标为已处理。`,
    settledChats: count => `已将 ${count} 个对话标为已处理。`,
    reopenedChats: count => `已重新打开 ${count} 个对话。`,
    busy: count => `${count} 个仍在运行或等待你的回答。`,
    pinned: count => `${count} 个已置顶，保持不变。`,
    changed: count => `${count} 个之后有变动，保持原样。`,
    settleFailed: count => `${count} 个未能标为已处理，请重试。`,
    reopenFailed: count => `${count} 个未能重新打开，请重试。`,
    unconfirmed: count => `${count} 个没有收到答复，重试前请先查看列表。`
  },
  'zh-hant': {
    oneList: '單一對話清單',
    settle: '標為已處理',
    reopen: '重新開啟',
    settled: '已處理',
    finished: '已完成',
    undo: '復原',
    allProjects: '所有專案',
    findProject: '尋找專案',
    select: '選取對話',
    done: '清除選取',
    showProject: '顯示專案',
    selected: count => `已選取 ${count} 個`,
    settledOne: title => `已將「${title}」標為已處理。`,
    settledChats: count => `已將 ${count} 個對話標為已處理。`,
    reopenedChats: count => `已重新開啟 ${count} 個對話。`,
    busy: count => `${count} 個仍在執行或等待你的回答。`,
    pinned: count => `${count} 個已釘選，保持不變。`,
    changed: count => `${count} 個之後有變動，保持原樣。`,
    settleFailed: count => `${count} 個未能標為已處理，請重試。`,
    reopenFailed: count => `${count} 個未能重新開啟，請重試。`,
    unconfirmed: count => `${count} 個沒有收到回覆，重試前請先查看清單。`
  },
  ar: {
    oneList: 'قائمة واحدة للمحادثات',
    settle: 'إنهاء',
    reopen: 'إعادة فتح',
    settled: 'المنتهية',
    finished: 'اكتمل',
    undo: 'تراجع',
    allProjects: 'كل المشاريع',
    findProject: 'ابحث عن مشروع',
    select: 'تحديد محادثات',
    done: 'إلغاء التحديد',
    showProject: 'عرض المشروع',
    selected: count => `المحدد: ${count}`,
    settledOne: title => `تم إنهاء «${title}».`,
    settledChats: count => `المحادثات المنتهية: ${count}.`,
    reopenedChats: count => `المحادثات المُعاد فتحها: ${count}.`,
    busy: count => `قيد التشغيل أو بانتظارك: ${count}.`,
    pinned: count => `مثبّتة وبقيت كما هي: ${count}.`,
    changed: count => `تغيّرت منذ ذلك الحين وبقيت كما هي: ${count}.`,
    settleFailed: count => `تعذّر إنهاء: ${count}. حاول مرة أخرى.`,
    reopenFailed: count => `تعذّرت إعادة فتح: ${count}. حاول مرة أخرى.`,
    unconfirmed: count => `لم يصل رد بشأن: ${count}. راجع القائمة قبل المحاولة مرة أخرى.`
  },
  ru: {
    oneList: 'Один список чатов',
    settle: 'Завершить',
    reopen: 'Открыть снова',
    settled: 'Завершённые',
    finished: 'Готово',
    undo: 'Отменить',
    allProjects: 'Все проекты',
    findProject: 'Найти проект',
    select: 'Выбрать чаты',
    done: 'Снять выделение',
    showProject: 'Показать проект',
    selected: count => `Выбрано: ${count}`,
    settledOne: title => `Чат «${title}» завершён.`,
    settledChats: count => `Завершено чатов: ${count}.`,
    reopenedChats: count => `Открыто снова чатов: ${count}.`,
    busy: count => `Ещё выполняются или ждут ответа: ${count}.`,
    pinned: count => `Закреплены, без изменений: ${count}.`,
    changed: count => `Изменились с тех пор, оставлены как есть: ${count}.`,
    settleFailed: count => `Не удалось завершить: ${count}. Повторите попытку.`,
    reopenFailed: count => `Не удалось открыть снова: ${count}. Повторите попытку.`,
    unconfirmed: count => `Нет ответа: ${count}. Проверьте список, прежде чем повторить.`
  }
}

export const inboxListCopy = redesignCopy('inboxList', COPY)

export const useInboxCopy = (): InboxCopy => inboxListCopy(useI18n().locale)
