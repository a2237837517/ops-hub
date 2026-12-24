import { reactive } from 'vue';

// 顶栏显示的在线/总数，由各页面拉取客户端数据时顺手更新。
export const hubState = reactive({
  online: 0,
  total: 0,
  loaded: false,
  refreshTick: 0,
  // 切换页面后再回到客户端页时，尽量恢复上次选中的客户端。
  lastSelectedClientId: '',
});

export function setHubClients(clients = []) {
  hubState.total = clients.length;
  hubState.online = clients.filter((client) => client.status === 'online').length;
  hubState.loaded = true;
}

export function requestClientsRefresh() {
  hubState.refreshTick += 1;
}
