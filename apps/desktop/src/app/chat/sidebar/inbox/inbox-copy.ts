import { type BundledLocale, useI18n } from '@/i18n'
import { redesignCopy } from '@/i18n/redesign-copy'

type Count = (count: number) => string

export interface InboxCopy {
  oneList: string
  settle: string
  reopen: string
  settled: string
  drafts: string
  allProjects: string
  findProject: string
  draft: string
  discardDraft: string
  selected: Count
  busy: Count
  notYet: Count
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
    drafts: 'Drafts',
    allProjects: 'All projects',
    findProject: 'Find a project',
    draft: 'Draft',
    discardDraft: 'Discard draft',
    selected: count => `${count} selected`,
    busy: count => `${count} still running or waiting for you.`,
    notYet: count => `${count} can’t be settled yet`,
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
    drafts: 'Entwürfe',
    allProjects: 'Alle Projekte',
    findProject: 'Projekt suchen',
    draft: 'Entwurf',
    discardDraft: 'Entwurf verwerfen',
    selected: count => `${count} ausgewählt`,
    busy: count => `Laufen noch oder warten auf dich: ${count}.`,
    notYet: count => `Noch nicht abschließbar: ${count}`,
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
    drafts: 'Brouillons',
    allProjects: 'Tous les projets',
    findProject: 'Rechercher un projet',
    draft: 'Brouillon',
    discardDraft: 'Supprimer le brouillon',
    selected: count => `${count} ${count < 2 ? 'sélectionné' : 'sélectionnés'}`,
    busy: count => `Encore en cours ou en attente de votre réponse : ${count}.`,
    notYet: count => `Pas encore classables : ${count}`,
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
    drafts: 'Borradores',
    allProjects: 'Todos los proyectos',
    findProject: 'Buscar un proyecto',
    draft: 'Borrador',
    discardDraft: 'Descartar borrador',
    selected: count => `${count} ${count === 1 ? 'seleccionado' : 'seleccionados'}`,
    busy: count => `Aún en curso o a la espera de tu respuesta: ${count}.`,
    notYet: count => `Aún no se pueden terminar: ${count}`,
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
    drafts: '下書き',
    allProjects: 'すべてのプロジェクト',
    findProject: 'プロジェクトを検索',
    draft: '下書き',
    discardDraft: '下書きを破棄',
    selected: count => `${count} 件を選択中`,
    busy: count => `実行中または回答待ち: ${count} 件。`,
    notYet: count => `まだ対応済みにできません: ${count} 件`,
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
    drafts: '草稿',
    allProjects: '所有项目',
    findProject: '查找项目',
    draft: '草稿',
    discardDraft: '放弃草稿',
    selected: count => `已选择 ${count} 个`,
    busy: count => `${count} 个仍在运行或等待你的回答。`,
    notYet: count => `${count} 个暂时无法标为已处理`,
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
    drafts: '草稿',
    allProjects: '所有專案',
    findProject: '尋找專案',
    draft: '草稿',
    discardDraft: '捨棄草稿',
    selected: count => `已選取 ${count} 個`,
    busy: count => `${count} 個仍在執行或等待你的回答。`,
    notYet: count => `${count} 個暫時無法標為已處理`,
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
    drafts: 'المسودات',
    allProjects: 'كل المشاريع',
    findProject: 'ابحث عن مشروع',
    draft: 'مسودة',
    discardDraft: 'تجاهل المسودة',
    selected: count => `المحدد: ${count}`,
    busy: count => `قيد التشغيل أو بانتظارك: ${count}.`,
    notYet: count => `لا يمكن إنهاؤها بعد: ${count}`,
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
    drafts: 'Черновики',
    allProjects: 'Все проекты',
    findProject: 'Найти проект',
    draft: 'Черновик',
    discardDraft: 'Удалить черновик',
    selected: count => `Выбрано: ${count}`,
    busy: count => `Ещё выполняются или ждут ответа: ${count}.`,
    notYet: count => `Пока нельзя завершить: ${count}`,
    changed: count => `Изменились с тех пор, оставлены как есть: ${count}.`,
    settleFailed: count => `Не удалось завершить: ${count}. Повторите попытку.`,
    reopenFailed: count => `Не удалось открыть снова: ${count}. Повторите попытку.`,
    unconfirmed: count => `Нет ответа: ${count}. Проверьте список, прежде чем повторить.`
  }
}

export const inboxListCopy = redesignCopy('inboxList', COPY)

export const useInboxCopy = (): InboxCopy => inboxListCopy(useI18n().locale)
