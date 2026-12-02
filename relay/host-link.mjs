// 主应用（src/relay-client.mjs）与中继包之间的桥。
// ws 只装在 relay/node_modules；Node 从「被引入文件所在目录」向上解析裸名，
// 所以根包内不能直接 import 'ws'——经本文件转手，根包 package.json 保持零依赖。
export { default as WebSocket } from 'ws';
