import { createRouter, createWebHashHistory } from 'vue-router';
import { activeModules, modules } from '../modules/index.js';

const routes = [
  { path: '/', redirect: '/clients' },
  ...modules.map((item) => ({
    path: item.path,
    name: item.id,
    component: item.component,
    meta: { title: item.title, moduleId: item.id },
  })),
  { path: '/:pathMatch(.*)*', redirect: '/clients' },
];

const router = createRouter({
  // 用 hash 路由，不依赖反代是否重写子路径，/ops/ 下刷新也不会 404。
  history: createWebHashHistory(),
  routes,
});

router.beforeEach((to) => {
  if (!to.name) return { path: '/clients' };
  // 模块被关闭后，直接访问它的地址回落到第一个可用模块。
  const module = modules.find((item) => item.id === to.name);
  if (module && !activeModules.value.some((item) => item.id === module.id)) {
    return { path: activeModules.value[0]?.path || '/clients' };
  }
  return true;
});

export default router;
