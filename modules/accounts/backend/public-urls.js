// 客户侧只暴露账号中心域名下的统一入口，真实核心域名/IP 仅保存在服务端配置。
export function resolvePublicUrls(config, service, req = null) {
  let base = String(config.core?.publicBaseUrl || '').trim();
  const gatewayPublic = service?.getMcpGatewaySettings?.().publicUrl || '';
  if (!base && gatewayPublic) {
    try {
      const u = new URL(gatewayPublic);
      let p = u.pathname.replace(/\/+$/, '');
      p = p.replace(/\/mcp$/i, '');
      u.pathname = `${p || ''}/`;
      u.search = '';
      u.hash = '';
      base = u.toString();
    } catch {
      // ignore invalid gateway URL
    }
  }
  if (!base && req) {
    try {
      const proto = String(req.headers['x-forwarded-proto'] || 'http').split(',')[0].trim() || 'http';
      const host = req.headers.host || 'localhost';
      base = `${proto}://${host}/`;
    } catch {
      base = '';
    }
  }
  if (!base) return { base: '', agentUrl: '', opsUiUrl: '', downloadsUrl: '' };
  if (!base.endsWith('/')) base += '/';
  const httpUrl = new URL(base);
  const wsUrl = new URL(base);
  wsUrl.protocol = httpUrl.protocol === 'https:' ? 'wss:' : 'ws:';
  const agentUrl = String(config.core?.publicAgentUrl || '').trim() || new URL('agent', wsUrl).toString();
  const opsUiUrl = String(config.core?.publicOpsUiUrl || '').trim() || new URL('ops/', httpUrl).toString();
  const downloadsUrl = String(config.core?.publicDownloadsUrl || '').trim() || new URL('downloads/', httpUrl).toString();
  return { base: httpUrl.toString(), agentUrl, opsUiUrl, downloadsUrl };
}
