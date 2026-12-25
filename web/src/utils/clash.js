// 生成 Clash / Mihomo 节点 YAML。和订阅里的 single node 格式保持一致。
export function buildClashYaml(client, info, mode) {
  const fallbackHost = typeof location !== 'undefined' && location.hostname ? location.hostname : '127.0.0.1';
  const host = info?.publicHost || info?.host || fallbackHost;
  const port = info?.port || 10010;
  const pass = info?.token || '';
  const name = client.name || client.id;

  if (mode === 'central') {
    // 模式①：连公网端口
    return `  - { name: '${name}', type: socks5, server: ${host}, port: ${port}, skip-cert-verify: true, password: ${pass}, username: ${client.id} }`;
  }
  // 模式②：连本地加密端口
  return `  - { name: '${name}(加密)', type: socks5, server: 127.0.0.1, port: 1080, skip-cert-verify: true, username: ${client.id} }`;
}

export async function copyText(text) {
  try {
    await navigator.clipboard.writeText(text);
    return true;
  } catch {
    throw new Error(`复制失败，请手动复制：\n\n${text}`);
  }
}
