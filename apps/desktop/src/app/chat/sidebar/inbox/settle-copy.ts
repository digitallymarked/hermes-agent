import { type BundledLocale, useI18n } from '@/i18n'
import { redesignCopy } from '@/i18n/redesign-copy'

/** Settling chats in the Inbox (settle-actions.ts, inbox-settled-shelf.tsx). */
export interface SettleCopy {
  settle: string
  reopen: string
  /** The shelf's heading, and the tag on a settled chat a search found. */
  settled: string
  stillRunning: string
  needsAnswer: string
  settledOne: (title: string) => string
  /** Chats picked together. */
  settledChats: (count: number) => string
  /** The same for ones brought back, and for one brought back from its own row. */
  reopenedChats: (count: number) => string
  leftLive: (count: number) => string
  leftPinned: (count: number) => string
  /** Used, archived, settled anew or moved to another project since the user saw them. */
  leftChanged: (count: number) => string
  leftFailed: (count: number) => string
  refusedOne: (title: string) => string
  reopenFailed: (count: number) => string
  undo: string
}

const COPY: Record<BundledLocale, SettleCopy> = {
  en: {
    settle: 'Settle',
    reopen: 'Reopen',
    settled: 'Settled',
    stillRunning: 'Still running',
    needsAnswer: 'Needs your answer',
    settledOne: title => `Settled “${title}”.`,
    settledChats: count => `Settled ${count} ${count === 1 ? 'chat' : 'chats'}.`,
    reopenedChats: count => `Reopened ${count} ${count === 1 ? 'chat' : 'chats'}.`,
    leftLive: count => `${count} still running or waiting for you.`,
    leftPinned: count => `${count} pinned, left as is.`,
    leftChanged: count => `${count} changed since, left as is.`,
    leftFailed: count => `${count} could not be settled. Try again.`,
    refusedOne: title => `“${title}” is still running or waiting for you.`,
    reopenFailed: count => `${count} could not be reopened. Try again.`,
    undo: 'Undo'
  },
  de: {
    settle: 'Abschließen',
    reopen: 'Wieder öffnen',
    settled: 'Abgeschlossen',
    stillRunning: 'Läuft noch',
    needsAnswer: 'Wartet auf deine Antwort',
    settledOne: title => `„${title}“ abgeschlossen.`,
    settledChats: count => `Abgeschlossene Chats: ${count}.`,
    reopenedChats: count => `Wieder geöffnete Chats: ${count}.`,
    leftLive: count => `Laufen noch oder warten auf dich: ${count}.`,
    leftPinned: count => `Angeheftet, unverändert: ${count}.`,
    leftChanged: count => `Inzwischen geändert, so belassen: ${count}.`,
    leftFailed: count => `Nicht abgeschlossen: ${count}. Versuche es erneut.`,
    refusedOne: title => `„${title}“ läuft noch oder wartet auf dich.`,
    reopenFailed: count => `Nicht wieder geöffnet: ${count}. Versuche es erneut.`,
    undo: 'Rückgängig'
  },
  fr: {
    settle: 'Classer',
    reopen: 'Rouvrir',
    settled: 'Classés',
    stillRunning: 'Encore en cours',
    needsAnswer: 'Attend votre réponse',
    settledOne: title => `« ${title} » classé.`,
    settledChats: count => `Chats classés : ${count}.`,
    reopenedChats: count => `Chats rouverts : ${count}.`,
    leftLive: count => `Encore en cours ou en attente de votre réponse : ${count}.`,
    leftPinned: count => `Épinglés, laissés tels quels : ${count}.`,
    leftChanged: count => `Modifiés entre-temps, laissés tels quels : ${count}.`,
    leftFailed: count => `Échecs du classement : ${count}. Réessayez.`,
    refusedOne: title => `« ${title} » est encore en cours ou attend votre réponse.`,
    reopenFailed: count => `Échecs de la réouverture : ${count}. Réessayez.`,
    undo: 'Annuler'
  },
  es: {
    settle: 'Dar por terminado',
    reopen: 'Reabrir',
    settled: 'Terminados',
    stillRunning: 'Aún en curso',
    needsAnswer: 'Espera tu respuesta',
    settledOne: title => `«${title}» terminado.`,
    settledChats: count => `Chats terminados: ${count}.`,
    reopenedChats: count => `Chats reabiertos: ${count}.`,
    leftLive: count => `Aún en curso o a la espera de tu respuesta: ${count}.`,
    leftPinned: count => `Fijados, sin cambios: ${count}.`,
    leftChanged: count => `Modificados entretanto, se dejaron como están: ${count}.`,
    leftFailed: count => `No se pudieron terminar: ${count}. Inténtalo de nuevo.`,
    refusedOne: title => `«${title}» sigue en curso o espera tu respuesta.`,
    reopenFailed: count => `No se pudieron reabrir: ${count}. Inténtalo de nuevo.`,
    undo: 'Deshacer'
  },
  ja: {
    settle: '対応済みにする',
    reopen: '再開',
    settled: '対応済み',
    stillRunning: '実行中',
    needsAnswer: '回答待ち',
    settledOne: title => `「${title}」を対応済みにしました。`,
    settledChats: count => `チャット ${count} 件を対応済みにしました。`,
    reopenedChats: count => `チャット ${count} 件を再開しました。`,
    leftLive: count => `実行中または回答待ち: ${count} 件。`,
    leftPinned: count => `ピン留めのため変更なし: ${count} 件。`,
    leftChanged: count => `その後に変更があったため、そのままにしました: ${count} 件。`,
    leftFailed: count => `対応済みにできませんでした: ${count} 件。もう一度お試しください。`,
    refusedOne: title => `「${title}」は実行中か、回答を待っています。`,
    reopenFailed: count => `再開できませんでした: ${count} 件。もう一度お試しください。`,
    undo: '元に戻す'
  },
  zh: {
    settle: '标为已处理',
    reopen: '重新打开',
    settled: '已处理',
    stillRunning: '仍在运行',
    needsAnswer: '等待你的回答',
    settledOne: title => `已将“${title}”标为已处理。`,
    settledChats: count => `已将 ${count} 个对话标为已处理。`,
    reopenedChats: count => `已重新打开 ${count} 个对话。`,
    leftLive: count => `${count} 个仍在运行或等待你的回答。`,
    leftPinned: count => `${count} 个已置顶，保持不变。`,
    leftChanged: count => `${count} 个之后有变动，保持原样。`,
    leftFailed: count => `${count} 个未能标为已处理，请重试。`,
    refusedOne: title => `“${title}”仍在运行或等待你的回答。`,
    reopenFailed: count => `${count} 个未能重新打开，请重试。`,
    undo: '撤销'
  },
  'zh-hant': {
    settle: '標為已處理',
    reopen: '重新開啟',
    settled: '已處理',
    stillRunning: '仍在執行',
    needsAnswer: '等待你的回答',
    settledOne: title => `已將「${title}」標為已處理。`,
    settledChats: count => `已將 ${count} 個對話標為已處理。`,
    reopenedChats: count => `已重新開啟 ${count} 個對話。`,
    leftLive: count => `${count} 個仍在執行或等待你的回答。`,
    leftPinned: count => `${count} 個已釘選，保持不變。`,
    leftChanged: count => `${count} 個之後有變動，保持原樣。`,
    leftFailed: count => `${count} 個未能標為已處理，請重試。`,
    refusedOne: title => `「${title}」仍在執行或等待你的回答。`,
    reopenFailed: count => `${count} 個未能重新開啟，請重試。`,
    undo: '復原'
  },
  ru: {
    settle: 'Завершить',
    reopen: 'Открыть снова',
    settled: 'Завершённые',
    stillRunning: 'Ещё выполняется',
    needsAnswer: 'Ждёт вашего ответа',
    settledOne: title => `Чат «${title}» завершён.`,
    settledChats: count => `Завершено чатов: ${count}.`,
    reopenedChats: count => `Открыто снова чатов: ${count}.`,
    leftLive: count => `Ещё выполняются или ждут ответа: ${count}.`,
    leftPinned: count => `Закреплены, без изменений: ${count}.`,
    leftChanged: count => `Изменились с тех пор, оставлены как есть: ${count}.`,
    leftFailed: count => `Не удалось завершить: ${count}. Повторите попытку.`,
    refusedOne: title => `Чат «${title}» ещё выполняется или ждёт вашего ответа.`,
    reopenFailed: count => `Не удалось открыть снова: ${count}. Повторите попытку.`,
    undo: 'Отменить'
  },
  ar: {
    settle: 'إنهاء',
    reopen: 'إعادة فتح',
    settled: 'المنتهية',
    stillRunning: 'لا تزال قيد التشغيل',
    needsAnswer: 'بانتظار إجابتك',
    settledOne: title => `تم إنهاء «${title}».`,
    settledChats: count => `المحادثات المنتهية: ${count}.`,
    reopenedChats: count => `المحادثات المُعاد فتحها: ${count}.`,
    leftLive: count => `قيد التشغيل أو بانتظارك: ${count}.`,
    leftPinned: count => `مثبّتة وبقيت كما هي: ${count}.`,
    leftChanged: count => `تغيّرت منذ ذلك الحين وبقيت كما هي: ${count}.`,
    leftFailed: count => `تعذّر إنهاء: ${count}. حاول مرة أخرى.`,
    refusedOne: title => `«${title}» لا تزال قيد التشغيل أو بانتظارك.`,
    reopenFailed: count => `تعذّرت إعادة فتح: ${count}. حاول مرة أخرى.`,
    undo: 'تراجع'
  }
}

export const resolveSettleCopy = redesignCopy('inboxSettle', COPY)

export function useSettleCopy(): SettleCopy {
  return resolveSettleCopy(useI18n().locale)
}
