// 能力目录与核心 Ops Hub 的 capability ID 保持一支部：核心只认 ID，展示/定价在这里。
export const CATALOG = [
  { id: 'client.list', name: '查看客户端', description: '查看自己名下的客户端列表', group: '基础' },
  { id: 'client.info', name: '查看客户端信息', description: '系统信息、延时、审计等只读信息', group: '基础' },
  { id: 'client.manage', name: '管理客户端', description: '重命名、删除、升级自己的客户端', group: '基础' },
  { id: 'agent.install', name: '安装客户端', description: '生成安装凭证，把自己的客户端接入 Hub', group: '基础' },
  { id: 'terminal.exec', name: '远程执行命令', description: '在客户端执行命令', group: '基础' },
  { id: 'file.read', name: '读取文件', description: '列目录、读取文件、tail、搜索', group: '基础' },
  { id: 'file.write', name: '写入/删除文件', description: '写入、删除文件', group: '基础' },
  { id: 'job.manage', name: '任务管理', description: '查看、读取输出、取消任务', group: '基础' },
  { id: 'terminal.session', name: '持久 Shell 会话', description: '同一会话保留 cd / 环境变量', group: '高级' },
  { id: 'file.transfer', name: '文件上传下载', description: '分块上传、下载文件', group: '高级' },
  { id: 'mcp.invoke', name: 'MCP 接口调用', description: '通过 MCP 协议调用远程运维工具', group: '基础' },
  { id: 'orchestration.run', name: '编排与批量执行', description: '批量 / 多客户端编排能力', group: '高级' },
  { id: 'proxy.manage', name: '代理与隧道', description: '代理管理、端口转发、隧道（预留，当前仅平台管理员）', group: '高级' },
];

export const DURATIONS = [
  { id: '1d', label: '1天', days: 1 },
  { id: '5d', label: '5天', days: 5 },
  { id: '7d', label: '7天', days: 7 },
  { id: '1m', label: '1个月', days: 30 },
  { id: '1y', label: '1年', days: 365 },
];

const BASIC_CAPS = [
  'client.list',
  'client.info',
  'client.manage',
  'agent.install',
  'terminal.exec',
  'file.read',
  'file.write',
  'job.manage',
  'mcp.invoke',
];

const PRO_CAPS = [...BASIC_CAPS, 'terminal.session', 'file.transfer', 'orchestration.run'];

function durationsWithPrices(prices) {
  return DURATIONS.map((item) => ({
    ...item,
    priceCents: prices[item.id] ?? 0,
  }));
}

export const DEFAULT_PLANS = [
  {
    id: 'basic',
    name: '基础版',
    description: '适合个人体验与轻量远程运维',
    capabilities: BASIC_CAPS,
    limits: { maxClients: 1, maxConcurrentJobs: 1 },
    durations: durationsWithPrices({ '1d': 200, '5d': 800, '7d': 1000, '1m': 3000, '1y': 29900 }),
    enabled: true,
  },
  {
    id: 'pro',
    name: '专业版',
    description: '多客户端、文件传输、持久会话与高级能力',
    capabilities: PRO_CAPS,
    limits: { maxClients: 5, maxConcurrentJobs: 5 },
    durations: durationsWithPrices({ '1d': 500, '5d': 2000, '7d': 2500, '1m': 6800, '1y': 59800 }),
    enabled: true,
  },
];

export const CAPABILITY_IDS = new Set(CATALOG.map((item) => item.id));

export function durationById(id) {
  return DURATIONS.find((item) => item.id === id) || null;
}
