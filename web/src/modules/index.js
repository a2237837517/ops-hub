import { computed, defineAsyncComponent, ref } from 'vue';
import {
  DesktopOutlined,
  DownloadOutlined,
  GlobalOutlined,
  ScheduleOutlined,
  SettingOutlined,
  StopOutlined,
} from '@ant-design/icons-vue';

// 模块注册表：界面菜单和路由都由这里生成。
// 后续增加模块（比如多用户、VIP 计费）只需往这里追加一项；
// 关闭某模块时把它的 id 从 enabledModuleIds 去掉即可，核心功能不依赖它也能用。
export const modules = [
  {
    id: 'clients',
    title: '客户端',
    path: '/clients',
    icon: DesktopOutlined,
    order: 10,
    core: true,
    component: defineAsyncComponent(() => import('../views/ClientsView.vue')),
  },
  {
    id: 'tasks',
    title: '任务中心',
    path: '/tasks',
    icon: ScheduleOutlined,
    order: 15,
    component: defineAsyncComponent(() => import('../views/TasksView.vue')),
  },
  {
    id: 'proxy',
    title: '代理管理',
    path: '/proxy',
    icon: GlobalOutlined,
    order: 20,
    component: defineAsyncComponent(() => import('../views/ProxyView.vue')),
  },
  {
    id: 'downloads',
    title: '下载',
    path: '/downloads',
    icon: DownloadOutlined,
    order: 30,
    core: true,
    component: defineAsyncComponent(() => import('../views/DownloadsView.vue')),
  },
  {
    id: 'revoked',
    title: '封禁管理',
    path: '/revoked',
    icon: StopOutlined,
    order: 40,
    core: true,
    component: defineAsyncComponent(() => import('../views/RevokedView.vue')),
  },
  {
    id: 'settings',
    title: '设置',
    path: '/settings',
    icon: SettingOutlined,
    order: 50,
    core: true,
    component: defineAsyncComponent(() => import('../views/SettingsView.vue')),
  },
];

// null = 全部启用；后续接入 VIP/模块授权时由外部设置允许的模块 id 列表。
export const enabledModuleIds = ref(null);

export const activeModules = computed(() => {
  const allowed = enabledModuleIds.value;
  return modules
    .filter((item) => !allowed || allowed.includes(item.id))
    .slice()
    .sort((a, b) => a.order - b.order);
});

export function setEnabledModuleIds(ids) {
  enabledModuleIds.value = Array.isArray(ids) ? ids : null;
}

export function findModuleByRouteName(name) {
  return modules.find((item) => item.id === name) || null;
}
