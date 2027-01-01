// Worker do Tradutor Retrô: ponte entre a página e o motor Bergamot (WASM).
// Baseado no worker.js de exemplo do bergamot-translator (MPL-2.0), com caminhos do projeto
// e respostas de erro explícitas. Fica na mesma pasta do HTML.
var translationService, modelRegistry;
var loadedModels = new Map();
const MODULE_JS = 'bergamot-translator-worker.js';
const REGISTRY_URL = './models/registry.json';
const MODEL_ROOT = './models/';
// Pacotes baixados pelo app ficam no Cache API, em pedaços (~8 MB), com um manifesto pack.json
// gravado por último. Só conta como instalado se o manifesto e todos os pedaços existem.
const PACK_CACHE = 'retro-tradutor-packs-v1';
const PACK_ORIGIN = 'https://packs.retro.invalid/';
const PIVOT = 'en';
const FILES = [
  { type: 'model', alignment: 256 }, { type: 'lex', alignment: 64 },
  { type: 'vocab', alignment: 64 }, { type: 'qualityModel', alignment: 64 }
];
const MODEL_CONFIG = `beam-size: 1
normalize: 1.0
word-penalty: 0
max-length-break: 128
mini-batch-words: 1024
workspace: 128
max-length-factor: 2.0
skip-cost: false
cpu-threads: 0
quiet: true
quiet-translation: true
gemm-precision: int8shiftAlphaAll
alignment: soft
`;
const postErr = (code, detail) => postMessage(['error', code, String(detail || '')]);

// O motor do npm vem sem o GEMM embutido: quem liga é este worker (igual ao translator-worker.js
// do pacote). Usa as funções "fallback" que já estão dentro do .wasm.
const GEMM_FALLBACK = {
  int8_prepare_a: 'int8PrepareAFallback',
  int8_prepare_b: 'int8PrepareBFallback',
  int8_prepare_b_from_transposed: 'int8PrepareBFromTransposedFallback',
  int8_prepare_b_from_quantized_transposed: 'int8PrepareBFromQuantizedTransposedFallback',
  int8_prepare_bias: 'int8PrepareBiasFallback',
  int8_multiply_and_add_bias: 'int8MultiplyAndAddBiasFallback',
  int8_select_columns_of_b: 'int8SelectColumnsOfBFallback'
};
const wasmGemm = () => Object.fromEntries(Object.entries(GEMM_FALLBACK).map(
  ([k, name]) => [k, (...a) => Module['asm'][name](...a)]));

var Module = {
  instantiateWasm: function (info, accept) {
    fetch('./bergamot-translator-worker.wasm')
      .then(r => { if (!r.ok) throw new Error('HTTP ' + r.status); return r.arrayBuffer(); })
      .then(bytes => WebAssembly.instantiate(bytes, Object.assign({}, info, { wasm_gemm: wasmGemm() })))
      .then(res => accept(res.instance))
      .catch(e => postErr('noengine', 'wasm: ' + e.message));
    return {};
  },
  onRuntimeInitialized: async function () {
    try {
      modelRegistry = await buildRegistry();
      postMessage(['import_reply', Object.keys(modelRegistry)]);
    } catch (e) { postErr('noregistry', e.message); }
  }
};

// Pacotes instalados (cache) + pasta models/ opcional. O cache vence se os dois existirem.
async function installedPacks() {
  const out = {};
  if (typeof caches === 'undefined') return out;
  let cache;
  try { cache = await caches.open(PACK_CACHE); } catch (e) { return out; }
  const keys = await cache.keys();
  const have = new Set(keys.map(k => k.url));
  for (const k of keys) {
    if (!k.url.endsWith('/pack.json') || !k.url.startsWith(PACK_ORIGIN)) continue;
    try {
      const man = await (await cache.match(k)).json();
      if (!man || man.v !== 1 || !man.pair || !man.files) continue;
      const entry = {};
      let ok = true;
      for (const type of Object.keys(man.files)) {
        const f = man.files[type];
        for (const part of f.parts) {
          if (!have.has(PACK_ORIGIN + man.pair + '/' + part.name)) ok = false;
        }
        entry[type] = { name: f.name, size: f.size, parts: f.parts, from: 'cache' };
      }
      if (ok && entry.model && entry.lex && entry.vocab) out[man.pair] = entry;
    } catch (e) { /* manifesto ilegível: ignora este pacote */ }
  }
  return out;
}

async function buildRegistry() {
  const reg = {};
  try {
    const r = await fetch(REGISTRY_URL);
    if (r.ok) Object.assign(reg, await r.json());
  } catch (e) { /* pasta models/ é opcional */ }
  Object.assign(reg, await installedPacks());
  return reg;
}

onmessage = async function (e) {
  const [cmd, a, b, c] = e.data;
  if (cmd === 'import') {
    try { importScripts(MODULE_JS); } catch (x) { postErr('noengine', x.message); }
  } else if (cmd === 'load_model') {
    try {
      if (!translationService) translationService = new Module.BlockingService({ cacheSize: 20000 });
      await loadPair(a, b);
      postMessage(['load_model_reply', true]);
    } catch (x) { postErr(x.code || 'model', x.message); }
  } else if (cmd === 'translate') {
    try { postMessage(['translate_reply', translate(a, b, c)]); }
    catch (x) { postErr('translate', x.message); }
  }
};

const need = (f, t) => {
  const pair = f + t;
  if (!modelRegistry || !modelRegistry[pair]) { const x = new Error('no model ' + pair); x.code = 'nomodel'; throw x; }
  return pair;
};
const pivoting = (f, t) => f !== PIVOT && t !== PIVOT;

async function loadPair(f, t) {
  const pairs = pivoting(f, t) ? [f + PIVOT, PIVOT + t] : [f + t];
  pairs.forEach(p => need(p.slice(0, 2), p.slice(2)));
  loadedModels.forEach(m => m.delete());
  loadedModels.clear();
  for (const p of pairs) await buildModel(p);
}

async function aligned(file, pair) {
  const spec = modelRegistry[pair][file.type];
  if (spec.from === 'cache') return alignedFromCache(file, pair, spec);
  const url = MODEL_ROOT + pair + '/' + spec.name;
  const r = await fetch(url);
  if (!r.ok) throw new Error('HTTP ' + r.status + ' ' + url);
  const bytes = new Int8Array(await r.arrayBuffer());
  const mem = new Module.AlignedMemory(bytes.byteLength, file.alignment);
  mem.getByteArrayView().set(bytes);
  return mem;
}

// Junta os pedaços direto na memória do motor. A memória do wasm pode crescer (e soltar a
// visão antiga) a cada await, então a visão é pedida de novo depois de cada pedaço lido.
async function alignedFromCache(file, pair, spec) {
  const cache = await caches.open(PACK_CACHE);
  const mem = new Module.AlignedMemory(spec.size, file.alignment);
  let offset = 0;
  for (const part of spec.parts) {
    const r = await cache.match(PACK_ORIGIN + pair + '/' + part.name);
    if (!r) throw new Error('pedaço ausente: ' + part.name);
    const bytes = new Uint8Array(await r.arrayBuffer());
    if (bytes.length !== part.size || offset + bytes.length > spec.size)
      throw new Error('pedaço com tamanho errado: ' + part.name);
    const view = mem.getByteArrayView();
    new Uint8Array(view.buffer, view.byteOffset, view.length).set(bytes, offset);
    offset += bytes.length;
  }
  if (offset !== spec.size) throw new Error('arquivo incompleto: ' + spec.name);
  return mem;
}

async function buildModel(pair) {
  const present = FILES.filter(f => modelRegistry[pair][f.type]);
  const mems = await Promise.all(present.map(f => aligned(f, pair)));
  const byType = {}; present.forEach((f, i) => { byType[f.type] = mems[i]; });
  const vocabs = new Module.AlignedMemoryList();
  vocabs.push_back(byType.vocab);
  loadedModels.set(pair, new Module.TranslationModel(
    MODEL_CONFIG, byType.model, byType.lex, vocabs, byType.qualityModel || null));
}

function get(f, t) {
  const m = loadedModels.get(f + t);
  if (!m) throw new Error('model ' + f + t + ' not loaded');
  return m;
}

function translate(f, t, paragraphs) {
  const opts = new Module.VectorResponseOptions();
  const src = new Module.VectorString();
  let resp;
  try {
    paragraphs.forEach(p => {
      opts.push_back({ qualityScores: false, alignment: true, html: false });
      src.push_back(p);
    });
    resp = pivoting(f, t)
      ? translationService.translateViaPivoting(get(f, PIVOT), get(PIVOT, t), src, opts)
      : translationService.translate(get(f, t), src, opts);
    const out = [];
    for (let i = 0; i < resp.size(); i++) out.push(resp.get(i).getTranslatedText());
    return out;
  } finally {
    src.delete(); opts.delete(); if (resp) resp.delete();
  }
}
