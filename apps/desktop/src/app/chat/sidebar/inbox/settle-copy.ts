import { type BundledLocale, useI18n } from '@/i18n'
import { redesignCopy } from '@/i18n/redesign-copy'

/** Settling chats and projects in the Inbox (settle-actions.ts, inbox-settled-shelf.tsx). */
export interface SettleCopy {
  settle: string
  reopen: string
  settleProject: string
  /** The shelf's heading, and the tag on a settled chat a search found. */
  settled: string
  stillRunning: string
  needsAnswer: string
  settledOne: (title: string) => string
  settledMany: (count: number, project: string) => string
  /** Chats picked together, whatever projects they are in. */
  settledChats: (count: number) => string
  /** The same for ones brought back, and for one brought back from its own row. */
  reopenedChats: (count: number) => string
  /** The whole project was settled, with the chats that went with it. */
  settledProject: (count: number, project: string) => string
  /** Follows `settledProject` for a project shared between agents: it was settled for each of them. */
  settledForAgents: (count: number) => string
  /** Follows the reasons some chats were left: the project is not settled yet. */
  projectStays: (project: string) => string
  nothingSettled: (project: string) => string
  leftLive: (count: number) => string
  leftPinned: (count: number) => string
  /** Used, archived or settled anew since the action that an Undo was to take back. */
  leftChanged: (count: number) => string
  leftFailed: (count: number) => string
  /** A project is settled or reopened with every chat it has, or not at all. */
  chatsUnread: (project: string) => string
  /** Follows `settledProject` when the project's messaging chats could not be listed. */
  messagingUnchecked: string
  refusedOne: (title: string) => string
  reopenFailed: (count: number) => string
  undo: string
}

const COPY: Record<BundledLocale, SettleCopy> = {
  en: {
    settle: 'Settle',
    reopen: 'Reopen',
    settleProject: 'Settle project',
    settled: 'Settled',
    stillRunning: 'Still running',
    needsAnswer: 'Needs your answer',
    settledOne: title => `Settled “${title}”.`,
    settledMany: (count, project) => `Settled ${count} ${count === 1 ? 'chat' : 'chats'} in ${project}.`,
    settledChats: count => `Settled ${count} ${count === 1 ? 'chat' : 'chats'}.`,
    reopenedChats: count => `Reopened ${count} ${count === 1 ? 'chat' : 'chats'}.`,
    settledProject: (count, project) =>
      count === 0 ? `Settled ${project}.` : `Settled ${project} with ${count} ${count === 1 ? 'chat' : 'chats'}.`,
    settledForAgents: count => `Settled for all ${count} agents that share it.`,
    projectStays: project => `${project} stays in the list until then.`,
    nothingSettled: project => `Nothing settled in ${project}.`,
    leftLive: count => `${count} still running or waiting for you.`,
    leftPinned: count => `${count} pinned, left as is.`,
    leftChanged: count => `${count} changed since, left as is.`,
    leftFailed: count => `${count} could not be settled. Try again.`,
    chatsUnread: project => `Not every chat of ${project} could be read, so nothing was changed. Try again.`,
    messagingUnchecked: 'Its messaging chats could not be checked, so some may still be open.',
    refusedOne: title => `“${title}” is still running or waiting for you.`,
    reopenFailed: count => `${count} could not be reopened. Try again.`,
    undo: 'Undo'
  },
  de: {
    settle: 'Abschließen',
    reopen: 'Wieder öffnen',
    settleProject: 'Projekt abschließen',
    settled: 'Abgeschlossen',
    stillRunning: 'Läuft noch',
    needsAnswer: 'Wartet auf deine Antwort',
    settledOne: title => `„${title}“ abgeschlossen.`,
    settledMany: (count, project) => `Abgeschlossene Chats in ${project}: ${count}.`,
    settledChats: count => `Abgeschlossene Chats: ${count}.`,
    reopenedChats: count => `Wieder geöffnete Chats: ${count}.`,
    settledProject: (count, project) =>
      count === 0 ? `${project} abgeschlossen.` : `${project} abgeschlossen, Chats: ${count}.`,
    settledForAgents: count => `Für alle ${count} Agenten abgeschlossen, die es teilen.`,
    projectStays: project => `${project} bleibt so lange in der Liste.`,
    nothingSettled: project => `In ${project} wurde nichts abgeschlossen.`,
    leftLive: count => `Laufen noch oder warten auf dich: ${count}.`,
    leftPinned: count => `Angeheftet, unverändert: ${count}.`,
    leftChanged: count => `Inzwischen geändert, so belassen: ${count}.`,
    leftFailed: count => `Nicht abgeschlossen: ${count}. Versuche es erneut.`,
    chatsUnread: project =>
      `Nicht alle Chats von ${project} konnten gelesen werden, daher wurde nichts geändert. Versuche es erneut.`,
    messagingUnchecked:
      'Die zugehörigen Messaging-Chats konnten nicht geprüft werden, einige sind vielleicht noch offen.',
    refusedOne: title => `„${title}“ läuft noch oder wartet auf dich.`,
    reopenFailed: count => `Nicht wieder geöffnet: ${count}. Versuche es erneut.`,
    undo: 'Rückgängig'
  },
  fr: {
    settle: 'Classer',
    reopen: 'Rouvrir',
    settleProject: 'Classer le projet',
    settled: 'Classés',
    stillRunning: 'Encore en cours',
    needsAnswer: 'Attend votre réponse',
    settledOne: title => `« ${title} » classé.`,
    settledMany: (count, project) => `Chats classés dans ${project} : ${count}.`,
    settledChats: count => `Chats classés : ${count}.`,
    reopenedChats: count => `Chats rouverts : ${count}.`,
    settledProject: (count, project) => (count === 0 ? `${project} classé.` : `${project} classé, chats : ${count}.`),
    settledForAgents: count => `Classé pour les ${count} agents qui le partagent.`,
    projectStays: project => `${project} reste dans la liste d’ici là.`,
    nothingSettled: project => `Rien n’a été classé dans ${project}.`,
    leftLive: count => `Encore en cours ou en attente de votre réponse : ${count}.`,
    leftPinned: count => `Épinglés, laissés tels quels : ${count}.`,
    leftChanged: count => `Modifiés entre-temps, laissés tels quels : ${count}.`,
    leftFailed: count => `Échecs du classement : ${count}. Réessayez.`,
    chatsUnread: project => `Certains chats de ${project} n’ont pas pu être lus, rien n’a donc été modifié. Réessayez.`,
    messagingUnchecked:
      'Ses discussions de messagerie n’ont pas pu être vérifiées, certaines sont peut-être encore ouvertes.',
    refusedOne: title => `« ${title} » est encore en cours ou attend votre réponse.`,
    reopenFailed: count => `Échecs de la réouverture : ${count}. Réessayez.`,
    undo: 'Annuler'
  },
  es: {
    settle: 'Dar por terminado',
    reopen: 'Reabrir',
    settleProject: 'Dar por terminado el proyecto',
    settled: 'Terminados',
    stillRunning: 'Aún en curso',
    needsAnswer: 'Espera tu respuesta',
    settledOne: title => `«${title}» terminado.`,
    settledMany: (count, project) => `Chats terminados en ${project}: ${count}.`,
    settledChats: count => `Chats terminados: ${count}.`,
    reopenedChats: count => `Chats reabiertos: ${count}.`,
    settledProject: (count, project) =>
      count === 0 ? `${project} terminado.` : `${project} terminado, chats: ${count}.`,
    settledForAgents: count => `Terminado para los ${count} agentes que lo comparten.`,
    projectStays: project => `${project} sigue en la lista hasta entonces.`,
    nothingSettled: project => `No se terminó nada en ${project}.`,
    leftLive: count => `Aún en curso o a la espera de tu respuesta: ${count}.`,
    leftPinned: count => `Fijados, sin cambios: ${count}.`,
    leftChanged: count => `Modificados entretanto, se dejaron como están: ${count}.`,
    leftFailed: count => `No se pudieron terminar: ${count}. Inténtalo de nuevo.`,
    chatsUnread: project =>
      `No se pudieron leer todos los chats de ${project}, así que no se cambió nada. Inténtalo de nuevo.`,
    messagingUnchecked: 'No se pudieron comprobar sus chats de mensajería; puede que algunos sigan abiertos.',
    refusedOne: title => `«${title}» sigue en curso o espera tu respuesta.`,
    reopenFailed: count => `No se pudieron reabrir: ${count}. Inténtalo de nuevo.`,
    undo: 'Deshacer'
  },
  ja: {
    settle: '対応済みにする',
    reopen: '再開',
    settleProject: 'プロジェクトを対応済みにする',
    settled: '対応済み',
    stillRunning: '実行中',
    needsAnswer: '回答待ち',
    settledOne: title => `「${title}」を対応済みにしました。`,
    settledMany: (count, project) => `${project} のチャット ${count} 件を対応済みにしました。`,
    settledChats: count => `チャット ${count} 件を対応済みにしました。`,
    reopenedChats: count => `チャット ${count} 件を再開しました。`,
    settledProject: (count, project) =>
      count === 0 ? `${project} を対応済みにしました。` : `${project} とチャット ${count} 件を対応済みにしました。`,
    settledForAgents: count => `共有している ${count} 個のエージェントすべてで対応済みにしました。`,
    projectStays: project => `それまで ${project} は一覧に残ります。`,
    nothingSettled: project => `${project} で対応済みにしたチャットはありません。`,
    leftLive: count => `実行中または回答待ち: ${count} 件。`,
    leftPinned: count => `ピン留めのため変更なし: ${count} 件。`,
    leftChanged: count => `その後に変更があったため、そのままにしました: ${count} 件。`,
    leftFailed: count => `対応済みにできませんでした: ${count} 件。もう一度お試しください。`,
    chatsUnread: project =>
      `${project} のチャットをすべて読み込めなかったため、何も変更していません。もう一度お試しください。`,
    messagingUnchecked: 'メッセージングチャットを確認できなかったため、未対応のものが残っている可能性があります。',
    refusedOne: title => `「${title}」は実行中か、回答を待っています。`,
    reopenFailed: count => `再開できませんでした: ${count} 件。もう一度お試しください。`,
    undo: '元に戻す'
  },
  zh: {
    settle: '标为已处理',
    reopen: '重新打开',
    settleProject: '将项目标为已处理',
    settled: '已处理',
    stillRunning: '仍在运行',
    needsAnswer: '等待你的回答',
    settledOne: title => `已将“${title}”标为已处理。`,
    settledMany: (count, project) => `已将 ${project} 中的 ${count} 个对话标为已处理。`,
    settledChats: count => `已将 ${count} 个对话标为已处理。`,
    reopenedChats: count => `已重新打开 ${count} 个对话。`,
    settledProject: (count, project) =>
      count === 0 ? `已将 ${project} 标为已处理。` : `已将 ${project} 及其 ${count} 个对话标为已处理。`,
    settledForAgents: count => `已为共享它的全部 ${count} 个智能体标为已处理。`,
    projectStays: project => `在此之前，${project} 会留在列表中。`,
    nothingSettled: project => `${project} 中没有对话被标为已处理。`,
    leftLive: count => `${count} 个仍在运行或等待你的回答。`,
    leftPinned: count => `${count} 个已置顶，保持不变。`,
    leftChanged: count => `${count} 个之后有变动，保持原样。`,
    leftFailed: count => `${count} 个未能标为已处理，请重试。`,
    chatsUnread: project => `无法读取 ${project} 的全部对话，因此未作任何更改。请重试。`,
    messagingUnchecked: '无法检查它的消息应用对话，其中可能仍有未处理的。',
    refusedOne: title => `“${title}”仍在运行或等待你的回答。`,
    reopenFailed: count => `${count} 个未能重新打开，请重试。`,
    undo: '撤销'
  },
  'zh-hant': {
    settle: '標為已處理',
    reopen: '重新開啟',
    settleProject: '將專案標為已處理',
    settled: '已處理',
    stillRunning: '仍在執行',
    needsAnswer: '等待你的回答',
    settledOne: title => `已將「${title}」標為已處理。`,
    settledMany: (count, project) => `已將 ${project} 中的 ${count} 個對話標為已處理。`,
    settledChats: count => `已將 ${count} 個對話標為已處理。`,
    reopenedChats: count => `已重新開啟 ${count} 個對話。`,
    settledProject: (count, project) =>
      count === 0 ? `已將 ${project} 標為已處理。` : `已將 ${project} 及其 ${count} 個對話標為已處理。`,
    settledForAgents: count => `已為共用它的全部 ${count} 個代理標為已處理。`,
    projectStays: project => `在此之前，${project} 會留在清單中。`,
    nothingSettled: project => `${project} 中沒有對話被標為已處理。`,
    leftLive: count => `${count} 個仍在執行或等待你的回答。`,
    leftPinned: count => `${count} 個已釘選，保持不變。`,
    leftChanged: count => `${count} 個之後有變動，保持原樣。`,
    leftFailed: count => `${count} 個未能標為已處理，請重試。`,
    chatsUnread: project => `無法讀取 ${project} 的全部對話，因此未作任何變更。請重試。`,
    messagingUnchecked: '無法檢查它的訊息應用對話，其中可能仍有未處理的。',
    refusedOne: title => `「${title}」仍在執行或等待你的回答。`,
    reopenFailed: count => `${count} 個未能重新開啟，請重試。`,
    undo: '復原'
  },
  ru: {
    settle: 'Завершить',
    reopen: 'Открыть снова',
    settleProject: 'Завершить проект',
    settled: 'Завершённые',
    stillRunning: 'Ещё выполняется',
    needsAnswer: 'Ждёт вашего ответа',
    settledOne: title => `Чат «${title}» завершён.`,
    settledMany: (count, project) => `Завершено чатов в ${project}: ${count}.`,
    settledChats: count => `Завершено чатов: ${count}.`,
    reopenedChats: count => `Открыто снова чатов: ${count}.`,
    settledProject: (count, project) =>
      count === 0 ? `Проект ${project} завершён.` : `Проект ${project} завершён, чатов: ${count}.`,
    settledForAgents: count => `Завершён для всех агентов, которым он доступен: ${count}.`,
    projectStays: project => `До тех пор ${project} остаётся в списке.`,
    nothingSettled: project => `В ${project} ничего не завершено.`,
    leftLive: count => `Ещё выполняются или ждут ответа: ${count}.`,
    leftPinned: count => `Закреплены, без изменений: ${count}.`,
    leftChanged: count => `Изменились с тех пор, оставлены как есть: ${count}.`,
    leftFailed: count => `Не удалось завершить: ${count}. Повторите попытку.`,
    chatsUnread: project =>
      `Не удалось прочитать все чаты в ${project}, поэтому ничего не изменено. Повторите попытку.`,
    messagingUnchecked: 'Не удалось проверить его чаты из мессенджеров: некоторые могли остаться открытыми.',
    refusedOne: title => `Чат «${title}» ещё выполняется или ждёт вашего ответа.`,
    reopenFailed: count => `Не удалось открыть снова: ${count}. Повторите попытку.`,
    undo: 'Отменить'
  },
  ar: {
    settle: 'إنهاء',
    reopen: 'إعادة فتح',
    settleProject: 'إنهاء المشروع',
    settled: 'المنتهية',
    stillRunning: 'لا تزال قيد التشغيل',
    needsAnswer: 'بانتظار إجابتك',
    settledOne: title => `تم إنهاء «${title}».`,
    settledMany: (count, project) => `المحادثات المنتهية في ${project}: ${count}.`,
    settledChats: count => `المحادثات المنتهية: ${count}.`,
    reopenedChats: count => `المحادثات المُعاد فتحها: ${count}.`,
    settledProject: (count, project) =>
      count === 0 ? `تم إنهاء ${project}.` : `تم إنهاء ${project}، المحادثات: ${count}.`,
    settledForAgents: count => `تم الإنهاء لجميع الوكلاء المشتركين فيه: ${count}.`,
    projectStays: project => `سيبقى ${project} في القائمة حتى ذلك الحين.`,
    nothingSettled: project => `لم يتم إنهاء أي محادثة في ${project}.`,
    leftLive: count => `قيد التشغيل أو بانتظارك: ${count}.`,
    leftPinned: count => `مثبّتة وبقيت كما هي: ${count}.`,
    leftChanged: count => `تغيّرت منذ ذلك الحين وبقيت كما هي: ${count}.`,
    leftFailed: count => `تعذّر إنهاء: ${count}. حاول مرة أخرى.`,
    chatsUnread: project => `تعذّرت قراءة جميع محادثات ${project}، لذلك لم يتغيّر شيء. حاول مرة أخرى.`,
    messagingUnchecked: 'تعذّر التحقق من محادثات المراسلة الخاصة به، وقد يظل بعضها مفتوحًا.',
    refusedOne: title => `«${title}» لا تزال قيد التشغيل أو بانتظارك.`,
    reopenFailed: count => `تعذّرت إعادة فتح: ${count}. حاول مرة أخرى.`,
    undo: 'تراجع'
  }
}

export const resolveSettleCopy = redesignCopy('inboxSettle', COPY)

export function useSettleCopy(): SettleCopy {
  return resolveSettleCopy(useI18n().locale)
}
