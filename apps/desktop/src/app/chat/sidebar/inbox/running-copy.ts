import { type BundledLocale, useI18n } from '@/i18n'
import { redesignCopy } from '@/i18n/redesign-copy'

type Count = (count: number) => string

export interface RunningCopy {
  /** How many background processes. */
  count: Count
  jobFailed: string
  job: string
  service: string
  unknown: string
  shared: (project: string) => string
  stopped: Count
  keptProject: (servers: number, chats: number, project: string) => string
  left: Count
  stopFailed: Count
  unanswered: string
  by: (helper: string) => string
}

const COPY: Record<BundledLocale, RunningCopy> = {
  en: {
    count: count => `${count} background ${count === 1 ? 'process' : 'processes'}`,
    jobFailed: 'Job failed',
    job: 'Job',
    service: 'Server',
    unknown: 'Unknown kind',
    shared: project => `Shared in ${project}`,
    by: helper => `by ${helper}`,
    stopped: count => `Stopped ${count} ${count === 1 ? 'server' : 'servers'}.`,
    keptProject: (servers, chats, project) => `${servers === 1 ? 'Server' : `${servers} servers`} kept: ${chats} other ${chats === 1 ? 'chat' : 'chats'} in ${project} ${chats === 1 ? 'is' : 'are'} open.`,
    left: count => `${count} ${count === 1 ? 'server' : 'servers'} left running: it could not be confirmed that no open chat needs ${count === 1 ? 'it' : 'them'}.`,
    stopFailed: count => `${count} could not be stopped and may still be running.`,
    unanswered: 'The gateway did not answer. Servers may still be running.'
  },
  de: {
    count: count => `${count} ${count === 1 ? 'Hintergrundprozess' : 'Hintergrundprozesse'}`,
    jobFailed: 'Job fehlgeschlagen',
    job: 'Job',
    service: 'Server',
    unknown: 'Art unbekannt',
    shared: project => `Geteilt in ${project}`,
    by: helper => `von ${helper}`,
    stopped: count => `Gestoppte Server: ${count}.`,
    keptProject: (servers, chats, project) => `Server laufen weiter: ${servers}. Andere offene Chats in ${project}: ${chats}.`,
    left: count => `Server laufen weiter: ${count}. Ob ein offener Chat sie braucht, ließ sich nicht klären.`,
    stopFailed: count => `Nicht gestoppt, laufen vielleicht noch: ${count}.`,
    unanswered: 'Das Gateway hat nicht geantwortet. Server laufen vielleicht noch.'
  },
  fr: {
    count: count => `${count} processus en arrière-plan`,
    jobFailed: 'Tâche échouée',
    job: 'Tâche',
    service: 'Serveur',
    unknown: 'Type inconnu',
    shared: project => `Partagé dans ${project}`,
    by: helper => `par ${helper}`,
    stopped: count => `Serveurs arrêtés : ${count}.`,
    keptProject: (servers, chats, project) => `Serveurs gardés : ${servers}. Autres discussions ouvertes dans ${project} : ${chats}.`,
    left: count => `Serveurs laissés actifs : ${count}. Impossible de vérifier si une discussion ouverte en a besoin.`,
    stopFailed: count => `Non arrêtés, peut-être encore actifs : ${count}.`,
    unanswered: 'La passerelle n’a pas répondu. Des serveurs sont peut-être encore actifs.'
  },
  es: {
    count: count => `${count} ${count === 1 ? 'proceso' : 'procesos'} en segundo plano`,
    jobFailed: 'Tarea fallida',
    job: 'Tarea',
    service: 'Servidor',
    unknown: 'Tipo desconocido',
    shared: project => `Compartido en ${project}`,
    by: helper => `por ${helper}`,
    stopped: count => `Servidores detenidos: ${count}.`,
    keptProject: (servers, chats, project) => `Servidores activos: ${servers}. Otros chats abiertos en ${project}: ${chats}.`,
    left: count => `Servidores que siguen activos: ${count}. No se pudo confirmar si un chat abierto los necesita.`,
    stopFailed: count => `No se pudieron detener y quizá sigan activos: ${count}.`,
    unanswered: 'El gateway no respondió. Puede que haya servidores activos.'
  },
  ja: {
    count: count => `バックグラウンドプロセス ${count} 件`,
    jobFailed: 'ジョブ失敗',
    job: 'ジョブ',
    service: 'サーバー',
    unknown: '種類不明',
    shared: project => `${project} で共有`,
    by: helper => `${helper} が起動`,
    stopped: count => `サーバー ${count} 件を停止しました。`,
    keptProject: (servers, chats, project) => `サーバー ${servers} 件は継続中: ${project} の他のチャット ${chats} 件が開いています。`,
    left: count => `サーバー ${count} 件は継続中: 開いているチャットで必要かどうか確認できませんでした。`,
    stopFailed: count => `停止できず、まだ実行中の可能性があります: ${count} 件。`,
    unanswered: 'ゲートウェイから応答がありません。サーバーはまだ実行中の可能性があります。'
  },
  zh: {
    count: count => `${count} 个后台进程`,
    jobFailed: '任务失败',
    job: '任务',
    service: '服务器',
    unknown: '类型未知',
    shared: project => `在 ${project} 中共享`,
    by: helper => `由 ${helper} 启动`,
    stopped: count => `已停止 ${count} 个服务器。`,
    keptProject: (servers, chats, project) => `保留 ${servers} 个服务器：${project} 中还有 ${chats} 个对话未处理。`,
    left: count => `${count} 个服务器仍在运行：无法确认是否有未处理的对话需要它们。`,
    stopFailed: count => `${count} 个未能停止，可能仍在运行。`,
    unanswered: '网关没有响应，服务器可能仍在运行。'
  },
  'zh-hant': {
    count: count => `${count} 個背景程序`,
    jobFailed: '工作失敗',
    job: '工作',
    service: '伺服器',
    unknown: '類型不明',
    shared: project => `在 ${project} 中共用`,
    by: helper => `由 ${helper} 啟動`,
    stopped: count => `已停止 ${count} 個伺服器。`,
    keptProject: (servers, chats, project) => `保留 ${servers} 個伺服器：${project} 中還有 ${chats} 個對話未處理。`,
    left: count => `${count} 個伺服器仍在執行：無法確認是否有未處理的對話需要它們。`,
    stopFailed: count => `${count} 個未能停止，可能仍在執行。`,
    unanswered: '閘道沒有回應，伺服器可能仍在執行。'
  },
  ar: {
    count: count => `العمليات في الخلفية: ${count}`,
    jobFailed: 'فشلت المهمة',
    job: 'مهمة',
    service: 'خادم',
    unknown: 'نوع غير معروف',
    shared: project => `مشترك في ${project}`,
    by: helper => `بواسطة ${helper}`,
    stopped: count => `الخوادم التي أُوقفت: ${count}.`,
    keptProject: (servers, chats, project) => `خوادم مستمرة: ${servers}. محادثات أخرى مفتوحة في ${project}: ${chats}.`,
    left: count => `خوادم ما زالت تعمل: ${count}. تعذّر التأكد من حاجة محادثة مفتوحة إليها.`,
    stopFailed: count => `تعذّر إيقافها وقد تكون ما زالت تعمل: ${count}.`,
    unanswered: 'لم تستجب البوابة. قد تكون الخوادم ما زالت تعمل.'
  },
  ru: {
    count: count => `Фоновые процессы: ${count}`,
    jobFailed: 'Задача не удалась',
    job: 'Задача',
    service: 'Сервер',
    unknown: 'Тип неизвестен',
    shared: project => `Общий в ${project}`,
    by: helper => `запустил ${helper}`,
    stopped: count => `Остановлено серверов: ${count}.`,
    keptProject: (servers, chats, project) => `Серверы работают: ${servers}. Других открытых чатов в ${project}: ${chats}.`,
    left: count => `Серверы оставлены: ${count}. Не удалось проверить, нужны ли они открытому чату.`,
    stopFailed: count => `Не удалось остановить, возможно, ещё работают: ${count}.`,
    unanswered: 'Шлюз не ответил. Серверы, возможно, ещё работают.'
  }
}

export const inboxRunningCopy = redesignCopy('inboxRunning', COPY)

export const useRunningCopy = (): RunningCopy => inboxRunningCopy(useI18n().locale)
