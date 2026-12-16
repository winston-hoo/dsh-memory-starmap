// ASAR-aware read-only package discovery and source lookup.
const fs = require('node:fs');
const path = require('node:path');
const install = process.env.DSH_INSTALL_DIR;
const root = path.dirname(install);
const mode = process.argv[2] || 'list';
const arg = process.argv[3] || '';
if (mode === 'ls') {
  const dir = process.argv[3] || install;
  for (const e of fs.readdirSync(dir, { withFileTypes: true })) console.log(e.isDirectory() ? e.name + '/' : e.name + ' ' + fs.statSync(path.join(dir, e.name)).size);
} else if (mode === 'list') {
  for (const dir of [install, root]) {
    console.log('DIR', dir);
    try {
      for (const n of fs.readdirSync(dir)) {
        if (/llm|agent|model|provider|session|chat|core/i.test(n)) console.log(' ', n);
      }
    } catch (e) { console.log(' ERR', e.code); }
  }
} else if (mode === 'find') {
  const hits = [];
  const exts = /\.(js|mjs|cjs|d\.ts|md|json|yml)$/;
  const seen = new Set();
  function walk(dir, depth) {
    if (depth < 0 || hits.length > 30) return;
    let ents = [];
    try { ents = fs.readdirSync(dir, { withFileTypes: true }); } catch { return; }
    for (const e of ents) {
      const p = path.join(dir, e.name);
      try {
        if (e.isDirectory()) {
          if (e.name === 'node_modules' && dir !== root) continue;
          if (e.name === 'node_modules') {
            for (const n of fs.readdirSync(p)) {
              const q = path.join(p, n);
              if (n === '@deepseek-ai') {
                for (const n2 of fs.readdirSync(q)) if (/llm|agent|model|provider|core|session/i.test(n2)) walk(path.join(q, n2), 4);
              } else if (n === '@deepseek-ai'.slice(0,0)) walk(q, 3);
            }
            continue;
          }
          walk(p, depth - 1);
        } else if (exts.test(e.name)) {
          const key = p.toLowerCase();
          if (seen.has(key)) continue; seen.add(key);
          const st = fs.statSync(p);
          if (st.size > 2_000_000) continue;
          const txt = fs.readFileSync(p, 'utf8');
          if (txt.includes(arg)) {
            const lines = txt.split(/\r?\n/);
            const li = lines.findIndex(l => l.includes(arg));
            hits.push({ p, line: li + 1, sample: lines.slice(Math.max(0, li - 1), li + 2).map(l => l.slice(0, 220)) });
            if (hits.length >= 12) return;
          }
        }
      } catch {}
    }
  }
  walk(install, 5);
  for (const h of hits) console.log(JSON.stringify(h));
  if (!hits.length) console.log('NO HITS');
} else if (mode === 'read') {
  const txt = fs.readFileSync(arg, 'utf8').split(/\r?\n/);
  const a = Number(process.argv[4] || 1), b = Number(process.argv[5] || 200);
  console.log(txt.slice(a - 1, b).map((l, i) => `${a + i}: ${l}`).join('\n'));
}
