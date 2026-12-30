import {
  createElement,
  Folder,
  FolderPlus,
  FolderOpen,
  Lock,
  LockOpen,
  Search,
  FilePlus,
  RefreshCw,
  Plus,
  X,
  PanelLeft,
  ChevronLeft,
  ChevronRight,
  ChevronDown,
  CodeXml,
  FileText,
  Link2,
  Download,
  Puzzle,
  Settings,
  PencilLine,
  Check,
  Cloud,
  Ellipsis,
  Star,
  Tag,
  Inbox,
  Archive,
  Bookmark,
  Heart,
  Zap,
  Flag,
  Lightbulb,
  Sparkles,
  Shield,
  Briefcase,
  Globe,
  Smartphone,
  AppWindow,
  Database,
  Server,
  Network,
  Box,
  FlaskConical,
  GitBranch,
  Package,
  Users,
  ListTodo,
  Terminal,
  Hammer,
  Send,
  HardDrive,
  Clock,
  Trash2,
  ArrowDownCircle,
  ArrowUpCircle,
  ArrowLeftRight,
  PlayCircle,
  Stethoscope,
  Workflow,
  LayoutGrid,
  Compass,
  Wrench,
  Paintbrush,
  Copy,
  MessageSquare,
  Image,
  Music,
  Video,
  BookOpen,
  Gamepad2,
  BarChart2,
  Mail,
  Calendar,
  Headphones,
  Camera,
} from 'lucide';

// Open Color palette ported directly from Sources/CategoryUI/CategoryArtwork.swift
export const CATEGORY_COLORS = [
  { name: '系统默认', hex: null, darkHex: null },
  { name: '蓝色', hex: '#1971C2', darkHex: '#4DABF7' },
  { name: '青色', hex: '#0C8599', darkHex: '#3BC9DB' },
  { name: '蓝绿', hex: '#099268', darkHex: '#38D9A9' },
  { name: '绿色', hex: '#2F9E44', darkHex: '#69DB7C' },
  { name: '黄绿', hex: '#66A80F', darkHex: '#A9E34B' },
  { name: '靛蓝', hex: '#3B5BDB', darkHex: '#748FFC' },
  { name: '紫色', hex: '#6741D9', darkHex: '#9775FA' },
  { name: '粉色', hex: '#C2255C', darkHex: '#F783AC' },
  { name: '红色', hex: '#E03131', darkHex: '#FF8787' },
  { name: '橙色', hex: '#E8590C', darkHex: '#FFA94D' },
  { name: '琥珀', hex: '#F08C00', darkHex: '#FFD43B' },
  { name: '石墨灰', hex: '#343A40', darkHex: '#CED4DA' },
];

export function resolveCategoryTint(hex, isDark = false) {
  if (!hex) return 'var(--accent)';
  if (isDark) {
    const found = CATEGORY_COLORS.find((c) => c.hex && c.hex.toUpperCase() === hex.toUpperCase());
    if (found?.darkHex) return found.darkHex;
  }
  return hex;
}

// 58 SF Symbol options ported from Sources/CategoryUI/CategoryArtwork.swift
export const CATEGORY_ICONS_COMMON = [
  { id: 'folder', name: '文件夹', icon: Folder },
  { id: 'star', name: '星标 收藏', icon: Star },
  { id: 'tag', name: '标签', icon: Tag },
  { id: 'tray', name: '收件箱', icon: Inbox },
  { id: 'archivebox', name: '归档', icon: Archive },
  { id: 'bookmark', name: '书签', icon: Bookmark },
  { id: 'heart', name: '喜欢', icon: Heart },
  { id: 'bolt', name: '闪电 快速', icon: Zap },
  { id: 'flag', name: '旗标', icon: Flag },
  { id: 'lightbulb', name: '灵感', icon: Lightbulb },
  { id: 'sparkles', name: '灵感 AI', icon: Sparkles },
  { id: 'lock.shield', name: '安全', icon: Shield },
];

export const CATEGORY_ICONS_PROJECTS = [
  { id: 'briefcase.fill', name: '工作 项目', icon: Briefcase },
  { id: 'chevron.left.forwardslash.chevron.right', name: '代码 开发', icon: CodeXml },
  { id: 'globe', name: '网页 前端', icon: Globe },
  { id: 'iphone', name: '手机 移动端', icon: Smartphone },
  { id: 'macwindow', name: '桌面客户端', icon: AppWindow },
  { id: 'cylinder', name: '数据库', icon: Database },
  { id: 'server.rack', name: '服务器 后端', icon: Server },
  { id: 'network', name: '网络 基础设施', icon: Network },
  { id: 'cube', name: '组件 模块', icon: Box },
  { id: 'testtube.2', name: '实验 测试', icon: FlaskConical },
  { id: 'doc.text', name: '文档', icon: FileText },
  { id: 'arrow.triangle.branch', name: '分支 Git', icon: GitBranch },
  { id: 'shippingbox', name: '发布 软件包', icon: Package },
  { id: 'person.2', name: '团队', icon: Users },
  { id: 'folder.badge.gearshape', name: '工程目录', icon: FolderOpen },
  { id: 'checklist', name: '任务 清单', icon: ListTodo },
];

export const CATEGORY_ICONS_SCRIPTS = [
  { id: 'terminal', name: '终端 命令', icon: Terminal },
  { id: 'hammer.fill', name: '构建 编译', icon: Hammer },
  { id: 'paperplane', name: '部署 发布', icon: Send },
  { id: 'arrow.triangle.2.circlepath', name: '同步', icon: RefreshCw },
  { id: 'externaldrive', name: '备份 存储', icon: HardDrive },
  { id: 'clock', name: '定时 计划', icon: Clock },
  { id: 'trash', name: '清理', icon: Trash2 },
  { id: 'gearshape.2', name: '配置 设置', icon: Settings },
  { id: 'arrow.down.circle', name: '下载 导入', icon: ArrowDownCircle },
  { id: 'arrow.up.circle', name: '上传 导出', icon: ArrowUpCircle },
  { id: 'arrow.left.arrow.right', name: '转换', icon: ArrowLeftRight },
  { id: 'play.circle', name: '执行', icon: PlayCircle },
  { id: 'stethoscope', name: '诊断', icon: Stethoscope },
  { id: 'doc.plaintext', name: '日志', icon: FileText },
  { id: 'point.3.connected.trianglepath.dotted', name: '工作流 自动化', icon: Workflow },
];

export const CATEGORY_ICONS_APPS = [
  { id: 'square.grid.2x2', name: '应用', icon: LayoutGrid },
  { id: 'safari', name: '浏览器', icon: Compass },
  { id: 'wrench.and.screwdriver', name: '开发工具', icon: Wrench },
  { id: 'paintbrush', name: '设计', icon: Paintbrush },
  { id: 'doc.on.doc', name: '办公', icon: Copy },
  { id: 'bubble.left.and.bubble.right', name: '沟通 聊天', icon: MessageSquare },
  { id: 'photo', name: '图片', icon: Image },
  { id: 'music.note', name: '音乐', icon: Music },
  { id: 'video', name: '视频', icon: Video },
  { id: 'gearshape', name: '系统工具 设置', icon: Settings },
  { id: 'book', name: '阅读', icon: BookOpen },
  { id: 'gamecontroller', name: '游戏', icon: Gamepad2 },
  { id: 'chart.bar', name: '数据分析', icon: BarChart2 },
  { id: 'cloud', name: '云盘', icon: Cloud },
  { id: 'envelope', name: '邮件', icon: Mail },
  { id: 'calendar', name: '日历', icon: Calendar },
  { id: 'headphones', name: '音频', icon: Headphones },
  { id: 'camera', name: '摄影', icon: Camera },
];

export const RECOMMENDED_CATEGORY_ICONS = [
  ...CATEGORY_ICONS_PROJECTS,
  ...CATEGORY_ICONS_COMMON,
].slice(0, 18);

export const ALL_CATEGORY_ICONS = [
  ...CATEGORY_ICONS_COMMON,
  ...CATEGORY_ICONS_PROJECTS,
  ...CATEGORY_ICONS_SCRIPTS,
  ...CATEGORY_ICONS_APPS,
];

const UI_ICON_MAP = {
  folder: Folder,
  'folder-plus': FolderPlus,
  'folder-open': FolderOpen,
  lock: Lock,
  'lock-open': LockOpen,
  search: Search,
  'file-plus': FilePlus,
  'refresh-cw': RefreshCw,
  plus: Plus,
  x: X,
  'panel-left': PanelLeft,
  'chevron-left': ChevronLeft,
  'chevron-right': ChevronRight,
  'chevron-down': ChevronDown,
  'code-xml': CodeXml,
  'file-text': FileText,
  link: Link2,
  download: Download,
  puzzle: Puzzle,
  settings: Settings,
  'pencil-line': PencilLine,
  check: Check,
  cloud: Cloud,
  ellipsis: Ellipsis,
  sparkles: Sparkles,
  terminal: Terminal,
  'puzzlepiece.extension': Puzzle,
};

for (const opt of ALL_CATEGORY_ICONS) {
  UI_ICON_MAP[opt.id] = opt.icon;
}

export function makeIcon(name, size = 15) {
  const def = UI_ICON_MAP[name] || Folder;
  const svg = createElement(def);
  svg.setAttribute('width', String(size));
  svg.setAttribute('height', String(size));
  svg.setAttribute('stroke-width', '1.8');
  return svg;
}

// Custom PreviewSymbol SVGs ported directly from PreviewBoard.swift
export function makePreviewPresetSvg(preset) {
  const ns = 'http://www.w3.org/2000/svg';
  const svg = document.createElementNS(ns, 'svg');
  svg.setAttribute('viewBox', '0 0 16 13');
  svg.setAttribute('width', '16');
  svg.setAttribute('height', '13');
  svg.setAttribute('fill', 'none');
  svg.setAttribute('stroke', 'currentColor');
  svg.setAttribute('stroke-width', '1.25');
  svg.setAttribute('stroke-linecap', 'round');
  svg.setAttribute('stroke-linejoin', 'round');

  const rect = document.createElementNS(ns, 'rect');
  rect.setAttribute('x', '0.75');
  rect.setAttribute('y', '0.75');
  rect.setAttribute('width', '14.5');
  rect.setAttribute('height', '11.5');
  rect.setAttribute('rx', '2');
  svg.appendChild(rect);

  const addLine = (x1, y1, x2, y2) => {
    const l = document.createElementNS(ns, 'line');
    l.setAttribute('x1', String(0.75 + x1 * 14.5));
    l.setAttribute('y1', String(0.75 + y1 * 11.5));
    l.setAttribute('x2', String(0.75 + x2 * 14.5));
    l.setAttribute('y2', String(0.75 + y2 * 11.5));
    svg.appendChild(l);
  };

  if (preset === 'two') {
    addLine(0.5, 0, 0.5, 1);
  } else if (preset === 'three') {
    addLine(1 / 3, 0, 1 / 3, 1);
    addLine(2 / 3, 0, 2 / 3, 1);
  } else if (preset === 'grid') {
    addLine(0.5, 0, 0.5, 1);
    addLine(0, 0.5, 1, 0.5);
  } else if (preset === 'wide') {
    addLine(0.42, 0, 0.42, 1);
    addLine(0, 0.5, 0.42, 0.5);
  }
  return svg;
}

// 6-dot Grip SVG ported from PreviewBoard.swift
export function makeGripSvg() {
  const ns = 'http://www.w3.org/2000/svg';
  const svg = document.createElementNS(ns, 'svg');
  svg.setAttribute('viewBox', '0 0 6 10');
  svg.setAttribute('width', '6');
  svg.setAttribute('height', '10');
  svg.setAttribute('fill', 'currentColor');
  for (const x of [1, 5]) {
    for (const y of [1, 5, 9]) {
      const c = document.createElementNS(ns, 'circle');
      c.setAttribute('cx', String(x));
      c.setAttribute('cy', String(y));
      c.setAttribute('r', '1');
      svg.appendChild(c);
    }
  }
  return svg;
}
