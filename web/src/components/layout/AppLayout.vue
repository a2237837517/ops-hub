<template>
  <a-layout class="app-shell">
    <a-layout-header class="app-header">
      <div class="header-left">
        <a-button type="text" class="collapse-btn" @click="collapsed = !collapsed">
          <MenuUnfoldOutlined v-if="collapsed" />
          <MenuFoldOutlined v-else />
        </a-button>
        <div class="brand">
          <CloudServerOutlined class="brand-icon" />
          <span>Ops Hub</span>
        </div>
      </div>

      <div class="header-actions">
        <span class="hub-status">
          <a-badge :status="onlineBadgeStatus" />
          <span v-if="hubState.loaded">在线 {{ hubState.online }} / 共 {{ hubState.total }}</span>
          <span v-else>连接中...</span>
        </span>
        <a-tooltip title="刷新客户端列表">
          <a-button :disabled="route.name !== 'clients'" @click="requestClientsRefresh">
            <template #icon><ReloadOutlined /></template>
            刷新
          </a-button>
        </a-tooltip>
        <a-button @click="logout">
          <template #icon><LogoutOutlined /></template>
          退出
        </a-button>
      </div>
    </a-layout-header>

    <a-layout class="app-body">
      <a-layout-sider
        v-model:collapsed="collapsed"
        :trigger="null"
        collapsible
        :width="200"
        :collapsed-width="64"
        theme="dark"
        class="app-sider"
      >
        <a-menu
          theme="dark"
          mode="inline"
          :selected-keys="selectedKeys"
          :items="menuItems"
          @click="onMenuClick"
        />
      </a-layout-sider>

      <a-layout class="app-main-layout">
        <div class="page-tabs-bar">
          <div
            v-for="tab in tabs"
            :key="tab.path"
            class="page-tab"
            :class="{ active: tab.path === route.path }"
            @click="router.push(tab.path)"
          >
            <span class="page-tab-title">{{ tab.title }}</span>
            <CloseOutlined class="page-tab-close" @click.stop="closeTab(tab.path)" />
          </div>
        </div>
        <a-layout-content class="app-content">
          <router-view v-slot="{ Component }">
            <component :is="Component" />
          </router-view>
        </a-layout-content>
      </a-layout>
    </a-layout>
  </a-layout>
</template>

<script setup>
import { computed, h, ref, watch } from 'vue';
import { useRoute, useRouter } from 'vue-router';
import {
  CloudServerOutlined,
  CloseOutlined,
  LogoutOutlined,
  MenuFoldOutlined,
  MenuUnfoldOutlined,
  ReloadOutlined,
} from '@ant-design/icons-vue';
import { activeModules, findModuleByRouteName } from '../../modules/index.js';
import { clearToken } from '../../stores/auth.js';
import { hubState, requestClientsRefresh } from '../../stores/hub.js';

const route = useRoute();
const router = useRouter();
const collapsed = ref(false);

const menuItems = computed(() =>
  activeModules.value.map((item) => ({
    key: item.id,
    label: item.title,
    icon: () => h(item.icon),
  })),
);

const selectedKeys = computed(() => [String(route.name || 'clients')]);

const onlineBadgeStatus = computed(() => {
  if (!hubState.loaded) return 'processing';
  return hubState.online > 0 ? 'success' : 'default';
});

const tabs = ref([]);

function ensureTab(currentRoute) {
  const title = currentRoute.meta?.title || findModuleByRouteName(currentRoute.name)?.title;
  if (!title) return;
  if (!tabs.value.some((tab) => tab.path === currentRoute.path)) {
    tabs.value.push({ path: currentRoute.path, title });
  }
}

watch(
  () => [route.path, route.meta?.title],
  () => ensureTab(route),
  { immediate: true },
);

// 模块被关闭时，把已打开的对应标签也清掉。
watch(activeModules, (list) => {
  const allowedPaths = new Set(list.map((item) => item.path));
  tabs.value = tabs.value.filter((tab) => allowedPaths.has(tab.path));
  if (!tabs.value.length && list.length) ensureTab(route);
});

function onMenuClick({ key }) {
  const module = activeModules.value.find((item) => item.id === key);
  if (module) router.push(module.path);
}

function closeTab(path) {
  const index = tabs.value.findIndex((tab) => tab.path === path);
  if (index < 0) return;
  const wasActive = path === route.path;
  tabs.value.splice(index, 1);
  if (!wasActive) return;
  const neighbors = tabs.value;
  const next = neighbors[Math.min(index, neighbors.length - 1)] || neighbors[index - 1];
  if (next) router.push(next.path);
  else router.push(activeModules.value[0]?.path || '/clients');
}

function logout() {
  clearToken();
  router.replace('/clients').catch(() => {});
}
</script>
