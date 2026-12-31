import { type BundledLocale, useI18n } from '@/i18n'
import { redesignCopy } from '@/i18n/redesign-copy'

type Count = (count: number) => string

export interface RunningCopy {
  running: string
  servers: Count
  jobFailed: string
  job: string
  service: string
  unknown: string
  kept: string
  shared: (project: string) => string
  noChat: string
  gone: string
  lost: string
  actions: string
  keep: string
  unkeep: string
  asService: string
  asJob: string
  stop: string
  open: string
  dismiss: string
  stopped: Count
  keptProject: (servers: number, chats: number, project: string) => string
  left: Count
  stopFailed: Count
  unanswered: string
  changeFailed: string
  copyCommand: string
  by: (helper: string) => string
  }

const COPY: Record<BundledLocale, RunningCopy> = {
  en: {
    running: 'Running',
    servers: count => `${count} ${count === 1 ? 'server' : 'servers'}`,
    jobFailed: 'Job failed',
    job: 'Job',
    service: 'Server',
    unknown: 'Unknown kind',
    kept: 'Kept running',
    shared: project => `Shared in ${project}`,
    noChat: 'Chat deleted',
    gone: 'Ended when Hermes restarted',
    copyCommand: 'Copy command',
    by: helper => `by ${helper}`,
    lost: 'No longer running',
    actions: 'Process actions',
    keep: 'Keep running',
    unkeep: 'Stop when its chat is settled',
    asService: 'This is a server',
    asJob: 'This is a job',
    stop: 'Stop',
    open: 'Open address',
    dismiss: 'Dismiss',
    stopped: count => `Stopped ${count} ${count === 1 ? 'server' : 'servers'}.`,
    keptProject: (servers, chats, project) => `${servers === 1 ? 'Server' : `${servers} servers`} kept: ${chats} other ${chats === 1 ? 'chat' : 'chats'} in ${project} ${chats === 1 ? 'is' : 'are'} open.`,
    left: count => `${count} ${count === 1 ? 'server' : 'servers'} left running: it could not be confirmed that no open chat needs ${count === 1 ? 'it' : 'them'}.`,
    stopFailed: count => `${count} could not be stopped and may still be running.`,
    unanswered: 'The gateway did not answer. Servers may still be running.',
    changeFailed: 'That could not be changed.'
  },
  de: {
    running: 'Läuft',
    servers: count => `${count} Server`,
    jobFailed: 'Job fehlgeschlagen',
    job: 'Job',
    service: 'Server',
    unknown: 'Art unbekannt',
    kept: 'Läuft weiter',
    shared: project => `Geteilt in ${project}`,
    noChat: 'Chat gelöscht',
    gone: 'Beim Neustart von Hermes beendet',
    copyCommand: 'Befehl kopieren',
    by: helper => `von ${helper}`,
    lost: 'Läuft nicht mehr',
    actions: 'Prozessaktionen',
    keep: 'Weiterlaufen lassen',
    unkeep: 'Stoppen, wenn der Chat abgeschlossen wird',
    asService: 'Das ist ein Server',
    asJob: 'Das ist ein Job',
    stop: 'Stoppen',
    open: 'Adresse öffnen',
    dismiss: 'Ausblenden',
    stopped: count => `Gestoppte Server: ${count}.`,
    keptProject: (servers, chats, project) => `Server laufen weiter: ${servers}. Andere offene Chats in ${project}: ${chats}.`,
    left: count => `Server laufen weiter: ${count}. Ob ein offener Chat sie braucht, ließ sich nicht klären.`,
    stopFailed: count => `Nicht gestoppt, laufen vielleicht noch: ${count}.`,
    unanswered: 'Das Gateway hat nicht geantwortet. Server laufen vielleicht noch.',
    changeFailed: 'Das ließ sich nicht ändern.'
  },
  fr: {
    running: 'En cours',
    servers: count => `${count} ${count < 2 ? 'serveur' : 'serveurs'}`,
    jobFailed: 'Tâche échouée',
    job: 'Tâche',
    service: 'Serveur',
    unknown: 'Type inconnu',
    kept: 'Reste actif',
    shared: project => `Partagé dans ${project}`,
    noChat: 'Discussion supprimée',
    gone: 'Arrêté au redémarrage de Hermes',
    copyCommand: 'Copier la commande',
    by: helper => `par ${helper}`,
    lost: 'N’est plus actif',
    actions: 'Actions du processus',
    keep: 'Laisser actif',
    unkeep: 'Arrêter quand sa discussion est classée',
    asService: 'C’est un serveur',
    asJob: 'C’est une tâche',
    stop: 'Arrêter',
    open: 'Ouvrir l’adresse',
    dismiss: 'Masquer',
    stopped: count => `Serveurs arrêtés : ${count}.`,
    keptProject: (servers, chats, project) => `Serveurs gardés : ${servers}. Autres discussions ouvertes dans ${project} : ${chats}.`,
    left: count => `Serveurs laissés actifs : ${count}. Impossible de vérifier si une discussion ouverte en a besoin.`,
    stopFailed: count => `Non arrêtés, peut-être encore actifs : ${count}.`,
    unanswered: 'La passerelle n’a pas répondu. Des serveurs sont peut-être encore actifs.',
    changeFailed: 'Modification impossible.'
  },
  es: {
    running: 'En ejecución',
    servers: count => `${count} ${count === 1 ? 'servidor' : 'servidores'}`,
    jobFailed: 'Tarea fallida',
    job: 'Tarea',
    service: 'Servidor',
    unknown: 'Tipo desconocido',
    kept: 'Sigue activo',
    shared: project => `Compartido en ${project}`,
    noChat: 'Chat eliminado',
    gone: 'Terminó al reiniciarse Hermes',
    copyCommand: 'Copiar comando',
    by: helper => `por ${helper}`,
    lost: 'Ya no está activo',
    actions: 'Acciones del proceso',
    keep: 'Mantener activo',
    unkeep: 'Detener al terminar su chat',
    asService: 'Es un servidor',
    asJob: 'Es una tarea',
    stop: 'Detener',
    open: 'Abrir dirección',
    dismiss: 'Descartar',
    stopped: count => `Servidores detenidos: ${count}.`,
    keptProject: (servers, chats, project) => `Servidores activos: ${servers}. Otros chats abiertos en ${project}: ${chats}.`,
    left: count => `Servidores que siguen activos: ${count}. No se pudo confirmar si un chat abierto los necesita.`,
    stopFailed: count => `No se pudieron detener y quizá sigan activos: ${count}.`,
    unanswered: 'El gateway no respondió. Puede que haya servidores activos.',
    changeFailed: 'No se pudo cambiar.'
  },
  ja: {
    running: '実行中',
    servers: count => `サーバー ${count} 件`,
    jobFailed: 'ジョブ失敗',
    job: 'ジョブ',
    service: 'サーバー',
    unknown: '種類不明',
    kept: '実行を継続',
    shared: project => `${project} で共有`,
    noChat: 'チャットは削除済み',
    gone: 'Hermes の再起動時に終了',
    copyCommand: 'コマンドをコピー',
    by: helper => `${helper} が起動`,
    lost: '実行されていません',
    actions: 'プロセスの操作',
    keep: '実行を続ける',
    unkeep: 'チャットを対応済みにしたら停止',
    asService: 'これはサーバーです',
    asJob: 'これはジョブです',
    stop: '停止',
    open: 'アドレスを開く',
    dismiss: '閉じる',
    stopped: count => `サーバー ${count} 件を停止しました。`,
    keptProject: (servers, chats, project) => `サーバー ${servers} 件は継続中: ${project} の他のチャット ${chats} 件が開いています。`,
    left: count => `サーバー ${count} 件は継続中: 開いているチャットで必要かどうか確認できませんでした。`,
    stopFailed: count => `停止できず、まだ実行中の可能性があります: ${count} 件。`,
    unanswered: 'ゲートウェイから応答がありません。サーバーはまだ実行中の可能性があります。',
    changeFailed: '変更できませんでした。'
  },
  zh: {
    running: '运行中',
    servers: count => `${count} 个服务器`,
    jobFailed: '任务失败',
    job: '任务',
    service: '服务器',
    unknown: '类型未知',
    kept: '保持运行',
    shared: project => `在 ${project} 中共享`,
    noChat: '对话已删除',
    gone: '已在 Hermes 重启时结束',
    copyCommand: '复制命令',
    by: helper => `由 ${helper} 启动`,
    lost: '已不在运行',
    actions: '进程操作',
    keep: '保持运行',
    unkeep: '对话处理完后停止',
    asService: '这是服务器',
    asJob: '这是任务',
    stop: '停止',
    open: '打开地址',
    dismiss: '忽略',
    stopped: count => `已停止 ${count} 个服务器。`,
    keptProject: (servers, chats, project) => `保留 ${servers} 个服务器：${project} 中还有 ${chats} 个对话未处理。`,
    left: count => `${count} 个服务器仍在运行：无法确认是否有未处理的对话需要它们。`,
    stopFailed: count => `${count} 个未能停止，可能仍在运行。`,
    unanswered: '网关没有响应，服务器可能仍在运行。',
    changeFailed: '无法更改。'
  },
  'zh-hant': {
    running: '執行中',
    servers: count => `${count} 個伺服器`,
    jobFailed: '工作失敗',
    job: '工作',
    service: '伺服器',
    unknown: '類型不明',
    kept: '保持執行',
    shared: project => `在 ${project} 中共用`,
    noChat: '對話已刪除',
    gone: '已在 Hermes 重新啟動時結束',
    copyCommand: '複製指令',
    by: helper => `由 ${helper} 啟動`,
    lost: '已不在執行',
    actions: '程序操作',
    keep: '保持執行',
    unkeep: '對話處理完後停止',
    asService: '這是伺服器',
    asJob: '這是工作',
    stop: '停止',
    open: '開啟位址',
    dismiss: '忽略',
    stopped: count => `已停止 ${count} 個伺服器。`,
    keptProject: (servers, chats, project) => `保留 ${servers} 個伺服器：${project} 中還有 ${chats} 個對話未處理。`,
    left: count => `${count} 個伺服器仍在執行：無法確認是否有未處理的對話需要它們。`,
    stopFailed: count => `${count} 個未能停止，可能仍在執行。`,
    unanswered: '閘道沒有回應，伺服器可能仍在執行。',
    changeFailed: '無法變更。'
  },
  ar: {
    running: 'قيد التشغيل',
    servers: count => `الخوادم: ${count}`,
    jobFailed: 'فشلت المهمة',
    job: 'مهمة',
    service: 'خادم',
    unknown: 'نوع غير معروف',
    kept: 'يستمر في العمل',
    shared: project => `مشترك في ${project}`,
    noChat: 'حُذفت المحادثة',
    gone: 'انتهى عند إعادة تشغيل Hermes',
    copyCommand: 'نسخ الأمر',
    by: helper => `بواسطة ${helper}`,
    lost: 'لم يعد يعمل',
    actions: 'إجراءات العملية',
    keep: 'إبقاؤه قيد التشغيل',
    unkeep: 'إيقافه عند إنهاء محادثته',
    asService: 'هذا خادم',
    asJob: 'هذه مهمة',
    stop: 'إيقاف',
    open: 'فتح العنوان',
    dismiss: 'إخفاء',
    stopped: count => `الخوادم التي أُوقفت: ${count}.`,
    keptProject: (servers, chats, project) => `خوادم مستمرة: ${servers}. محادثات أخرى مفتوحة في ${project}: ${chats}.`,
    left: count => `خوادم ما زالت تعمل: ${count}. تعذّر التأكد من حاجة محادثة مفتوحة إليها.`,
    stopFailed: count => `تعذّر إيقافها وقد تكون ما زالت تعمل: ${count}.`,
    unanswered: 'لم تستجب البوابة. قد تكون الخوادم ما زالت تعمل.',
    changeFailed: 'تعذّر التغيير.'
  },
  ru: {
    running: 'Запущено',
    servers: count => `Серверы: ${count}`,
    jobFailed: 'Задача не удалась',
    job: 'Задача',
    service: 'Сервер',
    unknown: 'Тип неизвестен',
    kept: 'Не останавливать',
    shared: project => `Общий в ${project}`,
    noChat: 'Чат удалён',
    gone: 'Завершён при перезапуске Hermes',
    copyCommand: 'Копировать команду',
    by: helper => `запустил ${helper}`,
    lost: 'Больше не работает',
    actions: 'Действия с процессом',
    keep: 'Не останавливать',
    unkeep: 'Остановить при завершении чата',
    asService: 'Это сервер',
    asJob: 'Это задача',
    stop: 'Остановить',
    open: 'Открыть адрес',
    dismiss: 'Скрыть',
    stopped: count => `Остановлено серверов: ${count}.`,
    keptProject: (servers, chats, project) => `Серверы работают: ${servers}. Других открытых чатов в ${project}: ${chats}.`,
    left: count => `Серверы оставлены: ${count}. Не удалось проверить, нужны ли они открытому чату.`,
    stopFailed: count => `Не удалось остановить, возможно, ещё работают: ${count}.`,
    unanswered: 'Шлюз не ответил. Серверы, возможно, ещё работают.',
    changeFailed: 'Не удалось изменить.'
  }
}

export const inboxRunningCopy = redesignCopy('inboxRunning', COPY)

export const useRunningCopy = (): RunningCopy => inboxRunningCopy(useI18n().locale)
