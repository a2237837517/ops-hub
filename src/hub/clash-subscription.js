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
    let index = 2;
    while (used.has(`${base} ${index}`)) index += 1;
    name = `${base} ${index}`;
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
  const usedNames = new Set(['OPS-HUB', 'OPS-HUB-AUTO', 'OPS-HUB-OVERSEAS', 'DIRECT']);
  const nodes = (Array.isArray(clients) ? clients : []).map((client) => ({
    name: uniqueNodeName(client, usedNames),
    client,
  }));
  const overseasNodes = nodes.filter(({ client }) => client.overseas);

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

  lines.push(`  - name: ${yamlQuote('OPS-HUB-OVERSEAS')}`);
  lines.push('    type: select');
  lines.push('    proxies:');
  for (const { name } of overseasNodes) lines.push(`      - ${yamlQuote(name)}`);
  lines.push(`      - ${yamlQuote('OPS-HUB')}`);
  lines.push(`      - ${yamlQuote('DIRECT')}`);

  lines.push('rules:');
  const overseasDomains = [
    // Google / YouTube
    'google.com', 'googleapis.com', 'gstatic.com', 'googleusercontent.com', 'googlevideo.com',
    'youtube.com', 'youtu.be', 'ytimg.com', 'ggpht.com', 'gmail.com', 'googlemail.com',
    'google.co.jp', 'google.com.hk', 'google.com.tw', 'google.com.sg', 'google.co.uk', 'google.com.au',
    // X / Twitter
    'x.com', 'twitter.com', 'twimg.com', 't.co',
    // Telegram
    'telegram.org', 'telegram.me', 't.me', 'telegra.ph', 'telesco.pe', 'tdesktop.com',
  ];
  for (const domain of overseasDomains) {
    lines.push(`  - ${yamlQuote(`DOMAIN-SUFFIX,${domain},OPS-HUB-OVERSEAS`)}`);
  }
  // 内网目标保持原路由（走 OPS-HUB），避免落到海外的 MATCH 分支。
  for (const cidr of ['10.0.0.0/8', '172.16.0.0/12', '192.168.0.0/16', '100.64.0.0/10', '127.0.0.0/8']) {
    lines.push(`  - ${yamlQuote(`IP-CIDR,${cidr},OPS-HUB,no-resolve`)}`);
  }
  for (const cidr of ['::1/128', 'fc00::/7', 'fe80::/10']) {
    lines.push(`  - ${yamlQuote(`IP-CIDR6,${cidr},OPS-HUB,no-resolve`)}`);
  }
  lines.push(`  - ${yamlQuote('GEOIP,CN,OPS-HUB')}`);
  lines.push(`  - ${yamlQuote('MATCH,OPS-HUB-OVERSEAS')}`);
  lines.push('');
  return lines.join('\n');
}
