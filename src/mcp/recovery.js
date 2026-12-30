import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { activePackage } from './runtime-loader.js';

// A disconnected chat cannot call team_status. The panel supplies the same
// instructions independently, without attempting to control a provider.
export const recovery = {
  safe_boundary: '保留原聊天、岗位和任务。暂停新写入，等在途操作结束，核对上一笔是否落账。结果不明时不要重放。',
  managed: '可更新连接在下一次安全调用检查激活包。更新失败时继续使用最后可用版本。',
  disconnected_connection: '原聊天如支持 /mcp，可打开 MCP servers。仅当显示 failed、支持重连、配置没有标为 changed 且 Reconnect 按钮可用时，由你评估后决定是否点击。Codex 可能重读该连接的全部 MCP 服务。',
  old_static_connection: '旧静态连接即使显示正常也可能仍在用旧版。保留连接，等待宿主支持在原聊天重新连接。不要主动制造故障。',
  changed_configuration: '配置显示 changed 时，按宿主实际的“下一条消息重启”提示处理。不要自动发消息触发，也不要重放原请求。',
  unsupported_host: '没有按钮或不支持 /mcp 时，当前无法确认一键恢复路径。保留原会话和任务，不换聊、不重绑、不重启应用、不结束进程。',
  verify: '重连后在原聊天核对握手、tools/list 和 team_status 的岗位、原任务、运行版本、源码摘要与治理字段。客户端可能缓存工具列表。新连接成功只能证明这次启动可用。',
};

export function installationStatus(env) {
  try {
    const home = env.TEAM_HUB_HOME || path.join(os.homedir(), '.team-hub');
    const entry = path.join(fs.realpathSync(home), 'mcp-entry.mjs');
    const { digest, version } = activePackage(entry);
    return { source_sha256: digest, package_version: version };
  } catch {
    return null;
  }
}

export function runtimeStatus(runtime, activation, tools) {
  // Compare again after dispatch: an update can finish while SQLite is busy.
  // This is diagnostic only and must never change the outcome of that call.
  let state = 'static';
  if (runtime) {
    try {
      const current = activePackage(activation.entry);
      state = runtime.retained ? 'retained' : current.key === activation.key ? 'current' : 'pending';
    } catch {
      state = 'unverified';
    }
  }
  const notice = {
    pending: '本次调用由原版本完成。下一次调用会检查新激活包。',
    retained: '新包未通过启动检查，仍使用最后可用版本。',
    unverified: '暂时无法核验当前入口，仍使用最后可用版本。',
  }[state];
  return {
    connection: runtime ? 'managed' : 'static',
    ...runtime,
    update_state: state,
    tools_sha256: createHash('sha256').update(JSON.stringify(tools)).digest('hex'),
    tool_count: tools.length,
    stale_on_disk: Boolean(notice),
    ...(notice && { upgrade_notice: notice }),
    recovery_guidance: recovery,
  };
}
