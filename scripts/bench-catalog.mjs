#!/usr/bin/env node
/**
 * Planner battery against the real HeLa catalog (discovery, not a toy list).
 * Usage: npm run build && HELA_ECOSYSTEM_ROOT=... node scripts/bench-catalog.mjs
 * MITOSIS_AGENT_ENABLED=false measures the no-model path.
 */
import { planTask } from '../dist/agent/agent.js';
import { MCPServerDiscovery } from '../dist/core/discovery.js';

const TASKS = [
  ['read the file package.json', 'read_file'],
  ['list the files in /tmp', 'list_directory'],
  ['write "hello" to notes.txt', 'write_file'],
  ['search for the word TODO inside the src folder', 'search_in_files'],
  ['copy report.pdf to the backup folder', 'copy_file'],
  ['search the web for Needle 2 benchmarks', 'google_search'],
  ['check disk usage on this machine', 'execute_command'],
  ['run npm test', 'execute_command'],
  ['what time is it in Tokyo', 'get_current_time'],
  ['open https://example.com in the browser', 'browser_navigate'],
  ['take a screenshot of the current web page', 'browser_screenshot'],
  ['click the login button on the page', 'browser_click'],
  ['list connected android devices', 'device_list'],
  ['scan this project for leaked secrets', 'security_scan'],
  ['search the knowledge graph for bimbel', 'search_nodes'],
  ['baca file package.json', 'read_file'],
  ['cari di web berita AI terbaru', 'google_search'],
  ['cek penggunaan disk', 'execute_command'],
  ['tampilkan isi folder /tmp', 'list_directory'],
  ['jam berapa sekarang di Tokyo', 'get_current_time'],
];

const discovery = new MCPServerDiscovery();
await discovery.discoverServers();
await discovery.analyzeTools();
const catalog = discovery.getTools().map((t) => ({
  name: t.name, description: t.description, server: t.serverName,
  schema: t.inputSchema?.properties ? t.inputSchema : undefined,
}));

let hit = 0, answered = 0, total = 0;
for (const [task, expected] of TASKS) {
  const t0 = Date.now();
  let line;
  try {
    const plan = await planTask(task, '', undefined, undefined, catalog);
    const names = plan.steps.map((s) => s.tool);
    const ok = names.some((n) => n === expected || n.endsWith('_' + expected));
    hit += ok; answered += 1;
    line = `${ok ? 'HIT ' : 'miss'} ${plan.source.padEnd(8)} ${names.join(',')}`;
  } catch (error) {
    line = 'FAIL ' + String(error.message).slice(0, 90);
  }
  const ms = Date.now() - t0;
  total += ms;
  console.log(`${String(ms).padStart(6)}ms ${task.slice(0, 44).padEnd(46)} ${line}`);
}
console.log(`SUMMARY catalog=${catalog.length} hit=${hit}/${TASKS.length} answered=${answered}/${TASKS.length} meanMs=${Math.round(total / TASKS.length)}`);
process.exit(0);
