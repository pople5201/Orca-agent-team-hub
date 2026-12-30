import * as modules from 'node:module';
import { parentPort, workerData, threadId } from 'node:worker_threads';

const { hooks, root, files, runtime } = workerData;
if (modules.registerHooks) {
  const { initialize, resolve, load } = await import(hooks);
  initialize({ root, files });
  modules.registerHooks({ resolve, load });
} else {
  // Node 22.5–22.14 uses the asynchronous loader API.
  modules.register(hooks, { data: { root, files } });
}
const { handleJsonRpcMessage } = await import(new URL('src/mcp/server.js', root));
const { closeAllDbs } = await import(new URL('src/core/db.js', root));
const probe = method => handleJsonRpcMessage({ jsonrpc: '2.0', id: 0, method });
const ping = await probe('ping');
const list = await probe('tools/list');
if (ping?.id !== 0 || !ping.result || ping.error || list?.id !== 0 || !Array.isArray(list.result?.tools)) {
  throw new Error('MCP readiness check failed');
}
parentPort.on('message', async ({ close, message, retained }) => {
  if (close) {
    closeAllDbs();
    parentPort.postMessage({ kind: 'closed' });
    parentPort.close();
    return;
  }
  const response = await handleJsonRpcMessage(message, process.env, {
    ...runtime, thread_id: threadId, retained,
  }, { entry: workerData.entry, key: workerData.key });
  parentPort.postMessage({ kind: 'reply', response });
});
parentPort.postMessage({ kind: 'ready', tools: list.result.tools });
