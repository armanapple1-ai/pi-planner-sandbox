// Small built-in code highlighter for Community posts and file viewers (no third-party library).
// highlight(code, lang) returns one HTML string per line; every span closes on its own line, so line
// numbers and long-file limits work line by line. All text is escaped before it is wrapped in spans.
(function (root) {
  const esc = s => String(s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
  const words = s => new Set(s.split(/\s+/).filter(Boolean));

  const C_LIKE = 'if else for while do switch case break continue return default goto try catch finally throw throws new delete this super null true false void';
  const KEYWORDS = {
    java: C_LIKE + ' class interface enum extends implements import package public private protected static final abstract synchronized volatile transient native int long short byte char boolean float double var record instanceof assert',
    javascript: C_LIKE + ' function const let var class extends import export from as async await yield typeof instanceof in of undefined static get set',
    typescript: C_LIKE + ' function const let var class extends implements interface type enum import export from as async await yield typeof instanceof in of undefined static public private protected readonly keyof any unknown never string number boolean',
    csharp: C_LIKE + ' class interface struct enum namespace using public private protected internal static readonly const sealed abstract virtual override async await var int long short byte char bool float double decimal string object base is as in out ref params get set',
    go: 'break case chan const continue default defer else fallthrough for func go goto if import interface map package range return select struct switch type var nil true false string int int64 float64 bool error byte rune',
    kotlin: C_LIKE + ' fun val var class object interface data sealed open override private public internal protected companion import package when is as in out by lazy suspend Int Long String Boolean Double Unit',
    c: C_LIKE + ' int long short char float double unsigned signed struct union enum typedef static extern const sizeof include define',
    cpp: C_LIKE + ' int long short char float double unsigned signed struct union enum typedef static extern const sizeof class public private protected virtual override namespace using template typename auto nullptr include define',
    rust: 'as break const continue crate else enum extern false fn for if impl in let loop match mod move mut pub ref return self Self static struct super trait true type unsafe use where while async await dyn Some None Ok Err',
    php: C_LIKE + ' function class public private protected static echo print require include namespace use extends implements array isset unset empty foreach as',
    swift: C_LIKE + ' func let var class struct enum protocol extension import guard in init self nil Int String Bool Double',
    scala: C_LIKE + ' def val var object class trait extends with import package match case implicit lazy sealed override',
    groovy: C_LIKE + ' def class import package println task apply plugins dependencies implementation repositories',
    python: 'and as assert async await break class continue def del elif else except False finally for from global if import in is lambda None nonlocal not or pass raise return True try while with yield self print',
    ruby: 'begin end def class module if elsif else unless while until for in do return yield nil true false self require puts and or not then case when rescue ensure',
    bash: 'if then else elif fi for while until do done case esac function in return export local readonly echo exit set unset source sudo cd',
    powershell: 'if else elseif foreach for while do until switch function param return try catch finally throw begin process end in',
    sql: 'select from where and or not insert into values update set delete create alter drop table index view join left right inner outer full on as group by order having limit offset union all distinct case when then else end is null like in between exists primary key foreign references begin commit rollback declare procedure function returns return trigger with merge grant revoke truncate cascade varchar number integer int date timestamp default constraint sequence nvl decode partition over rownum session parallel dml enable disable',
    css: 'important',
    graphql: 'query mutation subscription fragment on type input enum interface union scalar schema extend implements directive',
    proto: 'syntax package import option message enum service rpc returns repeated optional required oneof map string int32 int64 bool bytes double float',
    dockerfile: 'from run cmd label expose env add copy entrypoint volume user workdir arg onbuild stopsignal healthcheck shell as',
    yaml: 'true false null yes no on off',
    json: 'true false null',
    ini: 'true false',
  };
  const ALIASES = {
    js: 'javascript', jsx: 'javascript', mjs: 'javascript', cjs: 'javascript', ts: 'typescript', tsx: 'typescript',
    cs: 'csharp', 'c#': 'csharp', kt: 'kotlin', kts: 'kotlin', 'c++': 'cpp', h: 'c', hpp: 'cpp', rs: 'rust', rb: 'ruby',
    py: 'python', sh: 'bash', shell: 'bash', zsh: 'bash', console: 'bash', ps1: 'powershell', ps: 'powershell', psm1: 'powershell',
    plsql: 'sql', pgsql: 'sql', tsql: 'sql', mysql: 'sql', postgresql: 'sql', oracle: 'sql', yml: 'yaml', html: 'xml',
    htm: 'xml', xhtml: 'xml', xsd: 'xml', wsdl: 'xml', svg: 'xml', bpmn: 'xml', xsl: 'xml', xslt: 'xml', pom: 'xml',
    docker: 'dockerfile', patch: 'diff', properties: 'ini', conf: 'ini', cfg: 'ini', env: 'ini', toml: 'ini',
    gradle: 'groovy', scss: 'css', less: 'css', gql: 'graphql', protobuf: 'proto', jsonc: 'json', har: 'json', ipynb: 'json',
  };
  const LABELS = {
    sql: 'SQL', plsql: 'PL/SQL', pgsql: 'PostgreSQL', tsql: 'T-SQL', javascript: 'JavaScript', js: 'JavaScript',
    typescript: 'TypeScript', ts: 'TypeScript', java: 'Java', csharp: 'C#', cs: 'C#', 'c#': 'C#', python: 'Python',
    py: 'Python', go: 'Go', kotlin: 'Kotlin', kt: 'Kotlin', bash: 'Shell', sh: 'Shell', shell: 'Shell', zsh: 'Shell',
    powershell: 'PowerShell', ps1: 'PowerShell', yaml: 'YAML', yml: 'YAML', json: 'JSON', xml: 'XML', html: 'HTML',
    css: 'CSS', scss: 'SCSS', dockerfile: 'Dockerfile', diff: 'Diff', patch: 'Diff', properties: 'Properties',
    ini: 'INI', toml: 'TOML', rust: 'Rust', php: 'PHP', ruby: 'Ruby', groovy: 'Groovy', gradle: 'Gradle',
    swift: 'Swift', scala: 'Scala', c: 'C', cpp: 'C++', 'c++': 'C++', graphql: 'GraphQL', proto: 'Protocol Buffers',
    log: 'Log', text: 'Text', txt: 'Text', markdown: 'Markdown', md: 'Markdown', code: 'Code', svg: 'SVG',
  };
  const HASH = ['#'], SLASH = ['//'], CBLOCK = ['/*', '*/'];
  const CONFIG = {
    python: { line: HASH, strings: ['"""', "'''", '"', "'"], multi: ['"""', "'''"] },
    ruby: { line: HASH, strings: ['"', "'"] },
    bash: { line: HASH, strings: ['"', "'"], vars: /^\$(\{[^}]*\}|[\w@#?*!$-]+)/ },
    powershell: { line: HASH, block: ['<#', '#>'], strings: ['"', "'"], vars: /^\$[\w:]+/, cmdlet: /^[A-Z][a-z]+-[A-Z][A-Za-z]+/, ci: true },
    sql: { line: ['--'], block: CBLOCK, strings: ["'"], ci: true },
    yaml: { line: HASH, strings: ['"', "'"], keys: true },
    json: { strings: ['"'], jsonKeys: true },
    ini: { line: ['#', ';'], strings: ['"', "'"], ini: true },
    dockerfile: { line: HASH, strings: ['"', "'"], vars: /^\$(\{[^}]*\}|\w+)/, ci: true },
    css: { block: CBLOCK, strings: ['"', "'"] },
    javascript: { line: SLASH, block: CBLOCK, strings: ['`', '"', "'"], multi: ['`'] },
    typescript: { line: SLASH, block: CBLOCK, strings: ['`', '"', "'"], multi: ['`'] },
    go: { line: SLASH, block: CBLOCK, strings: ['`', '"', "'"], multi: ['`'], raw: ['`'] },
    php: { line: ['//', '#'], block: CBLOCK, strings: ['"', "'"], vars: /^\$\w+/ },
    graphql: { line: HASH, strings: ['"""', '"'], multi: ['"""'] },
  };
  for (const name of ['java', 'csharp', 'kotlin', 'c', 'cpp', 'rust', 'swift', 'scala', 'groovy', 'proto'])
    CONFIG[name] = { line: SLASH, block: CBLOCK, strings: ['"""', '"', "'"], multi: ['"""'] };
  for (const [name, config] of Object.entries(CONFIG)) config.keywords = words(KEYWORDS[name] || '');

  const resolve = lang => {
    const key = String(lang || '').trim().toLowerCase();
    const name = ALIASES[key] || key;
    return CONFIG[name] || name === 'xml' || name === 'diff' ? name : '';
  };

  function emit(tokens, cls, text) {
    if (!text) return;
    const last = tokens[tokens.length - 1];
    if (last && last.cls === cls) last.text += text; else tokens.push({ cls, text });
  }
  const html = tokens => tokens.map(t => t.cls ? `<span class="${t.cls}">${esc(t.text)}</span>` : esc(t.text)).join('');

  // Closing delimiter of a string, honouring backslash escapes unless the string is raw; -1 when open.
  function closeOf(line, from, quote, raw) {
    for (let i = from; i <= line.length - quote.length; i++) {
      if (!raw && line[i] === '\\') { i++; continue; }
      if (line.startsWith(quote, i)) return i + quote.length;
    }
    return -1;
  }

  function codeLine(line, config, state) {
    const tokens = [];
    let i = 0;
    if (state.comment) {
      const end = line.indexOf(state.comment);
      if (end < 0) { emit(tokens, 'cm-c', line); return tokens; }
      emit(tokens, 'cm-c', line.slice(0, end + state.comment.length)); i = end + state.comment.length; state.comment = null;
    }
    if (state.string) {
      const end = closeOf(line, 0, state.string, (config.raw || []).includes(state.string));
      if (end < 0) { emit(tokens, 'cm-s', line); return tokens; }
      emit(tokens, 'cm-s', line.slice(0, end)); i = end; state.string = null;
    }
    if (config.keys) {
      const key = /^(\s*(?:-\s+)?)([^\s#:'"][^:#]*?|"[^"]*"|'[^']*')(:)(?=\s|$)/.exec(line.slice(i));
      if (key && i === 0) { emit(tokens, null, key[1]); emit(tokens, 'cm-a', key[2]); emit(tokens, null, ':'); i = key[0].length; }
    }
    if (config.ini) {
      const section = /^\s*\[[^\]]*\]/.exec(line);
      if (section) { emit(tokens, 'cm-k', section[0]); i = section[0].length; }
      else {
        const key = /^(\s*)([^=:#;\s][^=:]*?)(\s*[=:])/.exec(line);
        if (key) { emit(tokens, null, key[1]); emit(tokens, 'cm-a', key[2]); emit(tokens, null, key[3]); i = key[0].length; }
      }
    }
    while (i < line.length) {
      const rest = line.slice(i);
      const lineComment = (config.line || []).find(m => rest.startsWith(m) && (m !== '#' || i === 0 || /\s/.test(line[i - 1])));
      if (lineComment) { emit(tokens, 'cm-c', rest); break; }
      if (config.block && rest.startsWith(config.block[0])) {
        const end = line.indexOf(config.block[1], i + config.block[0].length);
        if (end < 0) { emit(tokens, 'cm-c', rest); state.comment = config.block[1]; break; }
        emit(tokens, 'cm-c', line.slice(i, end + config.block[1].length)); i = end + config.block[1].length; continue;
      }
      const quote = (config.strings || []).find(q => rest.startsWith(q));
      if (quote) {
        const end = closeOf(line, i + quote.length, quote, (config.raw || []).includes(quote));
        if (end < 0) {
          emit(tokens, 'cm-s', rest);
          if ((config.multi || []).includes(quote)) state.string = quote;
          break;
        }
        const text = line.slice(i, end);
        emit(tokens, config.jsonKeys && /^\s*:/.test(line.slice(end)) ? 'cm-a' : 'cm-s', text); i = end; continue;
      }
      const variable = config.vars && config.vars.exec(rest);
      if (variable) { emit(tokens, 'cm-v', variable[0]); i += variable[0].length; continue; }
      const cmdlet = config.cmdlet && config.cmdlet.exec(rest);
      if (cmdlet) { emit(tokens, 'cm-k', cmdlet[0]); i += cmdlet[0].length; continue; }
      const prev = i ? line[i - 1] : '';
      const num = !/[\w$]/.test(prev) && /^(0x[\da-f]+|\d[\d_]*(\.\d+)?(e[+-]?\d+)?)[lfdmu]*\b/i.exec(rest);
      if (num) { emit(tokens, 'cm-n', num[0]); i += num[0].length; continue; }
      const word = /^[A-Za-z_][\w]*/.exec(rest);
      if (word) {
        const w = word[0];
        emit(tokens, config.keywords.has(config.ci ? w.toLowerCase() : w) ? 'cm-k' : null, w); i += w.length; continue;
      }
      emit(tokens, null, line[i]); i++;
    }
    return tokens;
  }

  function xmlLine(line, state) {
    const tokens = [];
    let i = 0;
    while (i < line.length) {
      if (state.comment) {
        const end = line.indexOf('-->', i);
        if (end < 0) { emit(tokens, 'cm-c', line.slice(i)); return tokens; }
        emit(tokens, 'cm-c', line.slice(i, end + 3)); i = end + 3; state.comment = false; continue;
      }
      if (state.tag) {
        const rest = line.slice(i);
        const close = /^\/?>|^\?>/.exec(rest);
        if (close) { emit(tokens, 'cm-t', close[0]); i += close[0].length; state.tag = false; continue; }
        const quote = /^("[^"]*"?|'[^']*'?)/.exec(rest);
        if (quote) { emit(tokens, 'cm-s', quote[0]); i += quote[0].length; continue; }
        const attr = /^[\w:.-]+/.exec(rest);
        if (attr) { emit(tokens, 'cm-a', attr[0]); i += attr[0].length; continue; }
        emit(tokens, null, line[i]); i++; continue;
      }
      const rest = line.slice(i);
      if (rest.startsWith('<!--')) { state.comment = true; emit(tokens, 'cm-c', '<!--'); i += 4; continue; }
      const open = /^<[/?!]?[\w:.-]*/.exec(rest);
      if (open && open[0].length > 1) { emit(tokens, 'cm-t', open[0]); i += open[0].length; state.tag = true; continue; }
      emit(tokens, null, line[i]); i++;
    }
    return tokens;
  }

  function diffLine(line) {
    if (/^(\+\+\+|---|@@|diff |index )/.test(line)) return [{ cls: 'cm-k', text: line }];
    if (line.startsWith('+')) return [{ cls: 'cm-add', text: line }];
    if (line.startsWith('-')) return [{ cls: 'cm-del', text: line }];
    return [{ cls: null, text: line }];
  }

  function detect(code) {
    const text = String(code || '').slice(0, 20000);
    const trimmed = text.trim();
    if (!trimmed) return '';
    if (/^(diff --git|@@ |\+\+\+ |--- )/m.test(text) && /^[+-]/m.test(text)) return 'diff';
    if (/^</.test(trimmed) && />\s*$/.test(trimmed)) return 'xml';
    if (/^[{[]/.test(trimmed)) { try { JSON.parse(trimmed); return 'json'; } catch (e) { /* not JSON */ } }
    if (/\b(select|insert|update|delete|create|alter|merge)\b[\s\S]*\b(from|into|set|table|where|view)\b/i.test(text)) return 'sql';
    if (/\$\w+\s*=|\b(Get|Set|New|Remove|Invoke|Write)-[A-Z]\w+/.test(text)) return 'powershell';
    if (/^\s*(def|class)\s+\w+[^\n]*:\s*$/m.test(text) || (/^\s*(import|from)\s+\w+/m.test(text) && !/[;{]/.test(text))) return 'python';
    if (/^#!.*\b(ba|z)?sh\b/.test(text) || /^\s*(echo|export|sudo|apt-get|chmod|cd)\s/m.test(text)) return 'bash';
    if (/\b(public|private|protected|class|void|static)\b[\s\S]*[{;]/.test(text)) return 'java';
    if (/\b(function|const|let|var)\b|=>/.test(text)) return 'javascript';
    const keyLines = text.split('\n').filter(l => /^\s*-?\s*[\w.-]+:(\s|$)/.test(l)).length;
    if (keyLines >= 2 && !/[;{}]/.test(text)) return 'yaml';
    return '';
  }

  function highlight(code, lang) {
    const lines = String(code == null ? '' : code).replace(/\r\n?/g, '\n').split('\n');
    const name = resolve(lang) || (lang && lang !== 'auto' && lang !== 'code' ? '' : resolve(detect(code)));
    if (!name) return lines.map(esc);
    const state = {};
    if (name === 'xml') return lines.map(l => html(xmlLine(l, state)));
    if (name === 'diff') return lines.map(l => html(diffLine(l)));
    return lines.map(l => html(codeLine(l, CONFIG[name], state)));
  }

  const label = lang => { const key = String(lang || '').trim().toLowerCase(); return key ? (LABELS[key] || key.toUpperCase()) : 'Code'; };
  const supports = lang => !!resolve(lang);
  const api = { highlight, detect, label, supports };
  if (typeof module !== 'undefined' && module.exports) module.exports = api;
  else root.CommunityHighlight = api;
})(typeof window !== 'undefined' ? window : globalThis);
