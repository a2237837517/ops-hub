// Clash Verge / Mihomo 订阅 YAML 生成。
// 订阅只包含中央 SOCKS5 模式允许且当前在线的 Agent：
// 每个节点 username = clientId，password = socks5.token，与直接复制单节点配置一致。
function yamlQuote(value) {
  // JSON 字符串是合法的 YAML 双引号标量，能安全处理引号、冒号、换行等字符。
  return JSON.stringify(String(value ?? ''));
}

function uniqueNodeName(agent, used) {
  const base =
    String(agent.name || agent.hostname || agent.id || 'client')
      .replace(/[\u0000-\u001f\u007f]+/g, ' ')
      .trim() || 'client';
  let name = base;
  if (used.has(name)) {
    const id = String(agent.id || '');
    const suffix = (id.length <= 16 ? id : id.slice(-6)) || String(used.size + 1);
    name = `${base} (${suffix})`;
    let index = 2;
    while (used.has(name)) {
      name = `${base} (${suffix}-${index})`;
      index += 1;
    }
  }
  used.add(name);
  return name;
}

export function subscriptionPath(token) {
  if (!token) return '';
  return `/sub/${encodeURIComponent(token)}/clash.yaml`;
}

export function buildClashSubscriptionYaml({ clients, socks5, now = new Date() } = {}) {
  const host = String(socks5?.publicHost || socks5?.host || '').trim();
  const port = Number(socks5?.port) || 1080;
  const password = String(socks5?.token || '');
  const usedNames = new Set(['OPS-HUB', 'OPS-HUB-AUTO', 'DIRECT']);
  const nodes = (Array.isArray(clients) ? clients : []).map((client) => ({
    name: uniqueNodeName(client, usedNames),
    client,
  }));

  const lines = [];
  lines.push('# Ops Hub Clash subscription');
  lines.push(`# generated: ${new Date(now).toISOString()}`);
  lines.push('mixed-port: 7890');
  lines.push('allow-lan: false');
  lines.push('mode: rule');
  lines.push('log-level: info');

  if (!nodes.length) {
    lines.push('proxies: []');
  } else {
    lines.push('proxies:');
    for (const { name, client } of nodes) {
      lines.push(`  - name: ${yamlQuote(name)}`);
      lines.push('    type: socks5');
      lines.push(`    server: ${yamlQuote(host)}`);
      lines.push(`    port: ${port}`);
      lines.push(`    username: ${yamlQuote(client.id)}`);
      lines.push(`    password: ${yamlQuote(password)}`);
      lines.push('    udp: false');
    }
  }

  lines.push('proxy-groups:');
  lines.push(`  - name: ${yamlQuote('OPS-HUB')}`);
  lines.push('    type: select');
  lines.push('    proxies:');
  if (nodes.length) {
    lines.push(`      - ${yamlQuote('OPS-HUB-AUTO')}`);
    for (const { name } of nodes) lines.push(`      - ${yamlQuote(name)}`);
    lines.push(`      - ${yamlQuote('DIRECT')}`);
  } else {
    lines.push(`      - ${yamlQuote('DIRECT')}`);
  }

  if (nodes.length) {
    lines.push(`  - name: ${yamlQuote('OPS-HUB-AUTO')}`);
    lines.push('    type: url-test');
    lines.push(`    url: ${yamlQuote('http://www.gstatic.com/generate_204')}`);
    lines.push('    interval: 300');
    lines.push('    tolerance: 50');
    lines.push('    proxies:');
    for (const { name } of nodes) lines.push(`      - ${yamlQuote(name)}`);
  }

  lines.push('rules:');
  lines.push(`  - ${yamlQuote('MATCH,OPS-HUB')}`);
  lines.push('');
  return lines.join('\n');
}
