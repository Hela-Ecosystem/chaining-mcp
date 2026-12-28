/**
 * Deterministic task-intent lexicon (English + Indonesian). It only ranks tools
 * that exist in the catalog: it feeds the Needle shortlist and the no-model
 * planner, and never invents a tool or an argument.
 */
export interface TaskIntent {
  pattern: RegExp;
  tools: string[];
}

const FILE = String.raw`(?:\bfiles?\b|\bberkas\b|[\w-]+\.[a-z]\w{0,4}\b)`;
const intent = (source: string, ...tools: string[]): TaskIntent => ({ pattern: new RegExp(source, 'i'), tools });

export const TASK_INTENTS: TaskIntent[] = [
  intent(String.raw`\b(what time|current time|local time|time is it|jam berapa|waktu sekarang)\b`, 'get_current_time'),
  intent(String.raw`\b(disk|drive|storage|memory|ram|cpu)\b.*\b(usage|space|free|left|full)\b|\b(usage|free space|space left|penggunaan|sisa|kapasitas)\b.*\b(disk|drive|storage|memory|memori|ram|cpu)\b`, 'execute_command'),
  intent(String.raw`^\s*(please |tolong )?(run|execute|jalankan|eksekusi|restart|reboot)\b|\b(shell command|npm|pytest|systemctl|git (status|log|diff|pull|push))\b|\b(restart|start|stop|reload)\b.*\b(service|daemon|layanan)\b`, 'execute_command'),
  intent(String.raw`\b(search|cari|find|look(ing)?( up)?|browse)\b.*\b(web|internet|online|google|news|berita)\b|\b(web|internet) search\b|\bgoogl(e|ing)\b`, 'google_search'),
  intent(String.raw`\b(knowledge graph|memory graph|graf pengetahuan)\b`, 'search_nodes'),
  intent(String.raw`\b(secrets?|credential leak|leaked|kredensial)\b`, 'security_scan', 'scan_project_secrets'),
  intent(String.raw`\b(android|adb)\b.*\bdevices?\b|\b(perangkat|hp) android\b|\bconnected devices\b`, 'device_list'),
  intent(String.raw`\b(screenshot|tangkapan layar)\b.*\b(page|web|browser|halaman)\b`, 'browser_screenshot'),
  intent(String.raw`\b(open|buka|navigate|go to|visit|kunjungi)\b.*(https?:\/\/|\bbrowser\b|\bwebsite\b|\bsitus\b)`, 'browser_navigate'),
  intent(String.raw`\b(click|klik)\b.*\b(button|link|page|tombol|halaman)\b`, 'browser_click'),
  intent(String.raw`\b(list|show|tampilkan|daftar|lihat|what|which|apa)\b.*\b(files|folders?|directory|direktori)\b.*\b(in|inside|under|di)\b|\b(list|show|tampilkan|daftar|lihat)\b.*\b(files|folder|directory|direktori|isi folder)\b|\bisi folder\b`, 'list_directory'),
  intent(String.raw`\b(search|grep|find|cari)\b.*(\b(in|inside|within|across|di|dalam)\b.*\b(files?|folder|directory|src|code|kode|repo|project|proyek)\b|\b(mentions?|occurrences?)\b)`, 'search_in_files'),
  intent(String.raw`\b(read|cat|open|show|view|baca|buka|lihat|tampilkan|isi)\b.*${FILE}`, 'read_file'),
  intent(String.raw`\b(write|save|tulis|simpan)\b.*${FILE}`, 'write_file'),
  intent(String.raw`\b(copy|duplicate|back ?up|salin|duplikat)\b.*(${FILE}|\bfolder\b)`, 'copy_file'),
  intent(String.raw`\b(move|rename|pindahkan|ganti nama)\b.*(${FILE}|\bfolder\b)`, 'move_file'),
  intent(String.raw`\b(delete|remove|erase|hapus)\b.*(${FILE}|\bfolder\b)`, 'delete_file'),
];

/** A broader match wins over read_file, which many verbs would also trigger. */
const SHADOWS_READ = new Set(['list_directory', 'search_in_files', 'google_search', 'browser_navigate']);

const NEGATED = /\b(?:do not|don['’]?t|never|without|avoid|must not|mustn['’]?t|should not|shouldn['’]?t|not to|jangan|tanpa|tidak)\b(?:[^,;\n.?!]|\.(?!\s|$))*?(?=,|;|\n|\?|!|\.\s|\.$|\b(?:but|and|then|tapi|lalu|dan)\b|$)/gi;

/** Drop what the user forbade, so "do not delete the file" can never suggest deleting it. */
export function stripNegated(task: string): string {
  return task.replace(NEGATED, ' ').trim();
}

/** Canonical tools named by the task's intents, in lexicon order. */
export function intentTools(task: string): string[] {
  // Quoted text is data (a query, a message), not the request; a quoted file name still reads as a file.
  const wanted = stripNegated(task.replace(/"([^"\n]*)"|\x60([^\x60\n]*)\x60|“([^”\n]*)”/g, (_span, a, b, c) => {
    const inner: string = a ?? b ?? c;
    // A URL or bare directory name is kept; file names and phrases are data.
    if (/^https?:\/\/\S+$/i.test(inner)) return inner;
    if (/\.[a-z]\w*$/i.test(inner)) return 'quoted.txt';
    return /\s/.test(inner) ? 'quoted' : inner;
  }));
  const tools = [...new Set(TASK_INTENTS.filter((entry) => entry.pattern.test(wanted)).flatMap((entry) => entry.tools))];
  return tools.some((tool) => SHADOWS_READ.has(tool)) ? tools.filter((tool) => tool !== 'read_file') : tools;
}

/** A timezone is derived from a place name, so its city must be in the text; bare "what time is it" allows UTC. */
function timezoneGrounded(text: string, zone: string): boolean {
  if (text.includes(zone.toLowerCase())) return true;
  const city = zone.split('/').pop()!.replace(/_/g, ' ').toLowerCase();
  return text.includes(city) || (city === 'utc' && !/\b(in|at|di)\s+\S/.test(text));
}

/** True when every string argument comes from the task text. */
export function argsGrounded(task: string, args: unknown): boolean {
  const haystack = task.toLowerCase();
  const grounded = (value: unknown, key = ''): boolean => {
    if (typeof value === 'string') return key === 'timezone' ? timezoneGrounded(haystack, value) : haystack.includes(value.toLowerCase());
    if (Array.isArray(value)) return value.every((item) => grounded(item, key));
    if (value && typeof value === 'object') return Object.entries(value).every(([k, v]) => grounded(v, k));
    return true;
  };
  return grounded(args);
}

/** Intent tools that only observe: safe to run when the lexicon and a hesitant model agree. */
export const READ_ONLY_INTENT_TOOLS: ReadonlySet<string> = new Set([
  'get_current_time', 'google_search', 'search_nodes', 'device_list',
  'browser_screenshot', 'list_directory', 'search_in_files', 'read_file',
]);

/**
 * True when every clause of the task is covered by its own successful call.
 * Lists and quantifiers ("a, b", "all files") are never settled: one call
 * cannot prove they are done.
 */
export function isTaskSettled(task: string, succeeded: Array<{ tool: string; args?: unknown }>): boolean {
  const wanted = stripNegated(task);
  if (/\b(all|each|every|semua|setiap)\b/i.test(wanted)) return false;
  const remaining = [...succeeded];
  const clauses = splitClauses(wanted).flatMap((clause) => clause.split(',')).map((clause) => clause.trim()).filter(Boolean);
  return clauses.length > 0 && clauses.every((clause) => {
    if ((clause.match(/[\w-]+\.[a-z]\w{0,4}\b/gi) ?? []).length > 1) return false;
    const tools = intentTools(clause);
    // The call must answer this clause: right tool, arguments taken from its words.
    const index = remaining.findIndex((call) => tools.includes(call.tool) && argsGrounded(clause, call.args));
    if (index < 0) return false;
    remaining.splice(index, 1);
    return true;
  });
}

/** Split a compound request into ordered clauses; quoted text (a file name, a message) is never split. */
export function splitClauses(task: string): string[] {
  const quoted: string[] = [];
  return task
    .replace(/"[^"\n]*"|\x60[^\x60\n]*\x60|“[^”\n]*”/g, (match) => `\u0000${quoted.push(match) - 1}\u0000`)
    .split(/\s*(?:;|\n|\s[&+]\s|,?\s+\b(?:and then|then|and|plus|also|lalu|kemudian|terus|dan|serta)\b\s+|\.\s+)\s*/i)
    .map((clause) => clause.replace(/\u0000(\d+)\u0000/g, (_, index) => quoted[Number(index)]).trim())
    .filter(Boolean);
}
