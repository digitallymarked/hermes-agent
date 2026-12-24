import type { BundledLocale } from '@/i18n'
import { redesignCopy } from '@/i18n/redesign-copy'
import type { PortalSidebarStyle } from '@/store/portal-sidebar-style'

type Row = readonly [title: string, description: string]

/** Settings › Appearance › Theme (HADESK-644): color mode, accent and sidebar view as titled rows. */
export interface AppearanceThemeCopy {
  colorMode: Row
  accent: Row
  sidebarView: string
  /** Each look's name under its thumbnail, and the one-liner the row shows while it is pointed at or chosen. */
  sidebarViews: Record<PortalSidebarStyle, Row>
  /** The switch to the sidebar as one list of chats (store/chat-inbox.ts). */
  inboxSidebar: Row
}

const COPY: Record<BundledLocale, AppearanceThemeCopy> = {
  en: {
    colorMode: ['Color mode', 'Use light or dark colors, or follow your system setting.'],
    accent: ['Accent', 'Set the color for highlights and selected controls.'],
    sidebarView: 'Sidebar view',
    sidebarViews: {
      cards: ['Default', 'Spacious cards, best if you run a few agents on one device.'],
      slim: ['Compact', 'Slimmer rows that still leave comfortable breathing room.'],
      rows: ['Extra compact', 'Maximum density to fit as many chats on screen as possible.']
    },
    inboxSidebar: ['One list of chats', 'Show every chat in one sidebar list, with one chat open at a time.']
  },
  zh: {
    colorMode: ['颜色模式', '使用浅色或深色，或跟随系统设置。'],
    accent: ['强调色', '设置高亮和已选控件的颜色。'],
    sidebarView: '侧边栏视图',
    sidebarViews: {
      cards: ['默认', '宽敞的卡片，适合在一台设备上运行少量智能体。'],
      slim: ['紧凑', '更窄的行，仍保留舒适的留白。'],
      rows: ['超紧凑', '最高密度，在屏幕上显示尽可能多的对话。']
    },
    inboxSidebar: ['单一对话列表', '在侧边栏的一个列表中显示所有对话，每次打开一个对话。']
  },
  'zh-hant': {
    colorMode: ['色彩模式', '使用淺色或深色，或跟隨系統設定。'],
    accent: ['強調色', '設定醒目提示與已選控制項的顏色。'],
    sidebarView: '側邊欄檢視',
    sidebarViews: {
      cards: ['預設', '寬敞的卡片，適合在一台裝置上執行少量代理程式。'],
      slim: ['緊湊', '更窄的列，仍保留舒適的留白。'],
      rows: ['超緊湊', '最高密度，在畫面上顯示盡可能多的對話。']
    },
    inboxSidebar: ['單一對話清單', '在側邊欄的一個清單中顯示所有對話，每次開啟一個對話。']
  },
  ja: {
    colorMode: ['カラーモード', 'ライトかダークを使うか、システム設定に合わせます。'],
    accent: ['アクセント', 'ハイライトと選択中の操作部品の色です。'],
    sidebarView: 'サイドバーの表示',
    sidebarViews: {
      cards: ['標準', 'ゆったりしたカード。1台のデバイスで少数のエージェントを使う場合に最適です。'],
      slim: ['コンパクト', '細めの行で、適度な余白も残します。'],
      rows: ['超コンパクト', 'できるだけ多くのチャットを画面に収める最高密度です。']
    },
    inboxSidebar: [
      'チャットを1つのリストに',
      'すべてのチャットをサイドバーの1つのリストに表示し、一度に1つのチャットを開きます。'
    ]
  },
  ar: {
    colorMode: ['وضع الألوان', 'استخدم الألوان الفاتحة أو الداكنة، أو اتبع إعداد النظام.'],
    accent: ['لون التمييز', 'يحدد لون العناصر المميزة وعناصر التحكم المحددة.'],
    sidebarView: 'عرض الشريط الجانبي',
    sidebarViews: {
      cards: ['افتراضي', 'بطاقات واسعة، الأفضل إذا كنت تشغّل عددًا قليلًا من الوكلاء على جهاز واحد.'],
      slim: ['مضغوط', 'صفوف أنحف مع مساحة مريحة.'],
      rows: ['مضغوط جدًا', 'أقصى كثافة لعرض أكبر عدد ممكن من المحادثات على الشاشة.']
    },
    inboxSidebar: [
      'قائمة واحدة للمحادثات',
      'يعرض كل المحادثات في قائمة واحدة في الشريط الجانبي، مع فتح محادثة واحدة في كل مرة.'
    ]
  },
  ru: {
    colorMode: ['Цветовой режим', 'Светлые или тёмные цвета либо как в системе.'],
    accent: ['Акцент', 'Цвет выделения и выбранных элементов управления.'],
    sidebarView: 'Вид боковой панели',
    sidebarViews: {
      cards: ['Стандартный', 'Просторные карточки — удобно, если на устройстве немного агентов.'],
      slim: ['Компактный', 'Строки уже, но с удобными отступами.'],
      rows: ['Сверхкомпактный', 'Максимальная плотность, чтобы на экране помещалось как можно больше чатов.']
    },
    inboxSidebar: ['Один список чатов', 'Все чаты в одном списке боковой панели, открыт один чат за раз.']
  },
  fr: {
    colorMode: ['Mode de couleur', 'Couleurs claires ou sombres, ou selon le réglage du système.'],
    accent: ['Accent', 'La couleur des éléments mis en avant et des commandes sélectionnées.'],
    sidebarView: 'Vue de la barre latérale',
    sidebarViews: {
      cards: ['Par défaut', 'Des cartes spacieuses, idéales avec quelques agents sur un appareil.'],
      slim: ['Compacte', 'Des lignes plus fines qui gardent un espace confortable.'],
      rows: ['Très compacte', 'Densité maximale pour afficher le plus de discussions possible.']
    },
    inboxSidebar: [
      'Une seule liste de discussions',
      'Affiche toutes les discussions dans une seule liste de la barre latérale, avec une discussion ouverte à la fois.'
    ]
  },
  de: {
    colorMode: ['Farbmodus', 'Helle oder dunkle Farben verwenden oder der Systemeinstellung folgen.'],
    accent: ['Akzent', 'Die Farbe für Hervorhebungen und ausgewählte Bedienelemente.'],
    sidebarView: 'Seitenleistenansicht',
    sidebarViews: {
      cards: ['Standard', 'Großzügige Karten, ideal für wenige Agenten auf einem Gerät.'],
      slim: ['Kompakt', 'Schmalere Zeilen mit angenehm viel Luft.'],
      rows: ['Extra kompakt', 'Maximale Dichte, damit möglichst viele Chats auf den Bildschirm passen.']
    },
    inboxSidebar: [
      'Eine Chatliste',
      'Zeigt alle Chats in einer Liste in der Seitenleiste, mit jeweils einem geöffneten Chat.'
    ]
  },
  es: {
    colorMode: ['Modo de color', 'Usa colores claros u oscuros, o sigue el ajuste del sistema.'],
    accent: ['Acento', 'El color de los resaltados y los controles seleccionados.'],
    sidebarView: 'Vista de la barra lateral',
    sidebarViews: {
      cards: ['Predeterminada', 'Tarjetas amplias, ideal si usas pocos agentes en un dispositivo.'],
      slim: ['Compacta', 'Filas más finas que conservan un espacio cómodo.'],
      rows: ['Muy compacta', 'Máxima densidad para ver tantos chats como sea posible.']
    },
    inboxSidebar: [
      'Una sola lista de chats',
      'Muestra todos los chats en una sola lista de la barra lateral, con un chat abierto a la vez.'
    ]
  }
}

export const appearanceThemeCopy = redesignCopy('appearanceTheme', COPY)
