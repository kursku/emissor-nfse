/** Formulário de emissão manual: os trechos de configuração e de envio de painel.html, com DOM, fetch e localStorage falsos. */
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import assert from 'node:assert/strict';

const html = readFileSync(new URL('./painel.html', import.meta.url), 'utf8').replace(/\r\n/g, '\n');

function trecho(de: string, ate: string): string {
  const inicio = html.indexOf(de);
  const fim = html.indexOf(ate, inicio);
  assert.ok(inicio > 0 && fim > inicio, de);
  return html.slice(inicio, fim);
}

type Resposta = { status: number; corpo?: unknown } | 'sem-rede' | 'prazo';

const REAL = { modoSimulacao: false, ambiente: 1, mensagemAmbiente: 'faixa' };
const CHAVE_PENDENTE = 'nfse-painel:emissao-pendente';
const passo = () => new Promise((ok) => setImmediate(ok));

/** localStorage de um navegador; duas páginas com o mesmo objeto são duas abas, ou uma recarga. */
function armazem(inicial?: string) {
  const dados = new Map<string, string>(inicial === undefined ? [] : [[CHAVE_PENDENTE, inicial]]);
  return {
    dados,
    falha: false,
    getItem(chave: string) { if (this.falha) throw new Error('SecurityError'); return dados.get(chave) ?? null; },
    setItem(chave: string, valor: string) { if (this.falha) throw new Error('QuotaExceededError'); dados.set(chave, valor); },
    removeItem(chave: string) { if (this.falha) throw new Error('SecurityError'); dados.delete(chave); },
  };
}
const guardado = (a: ReturnType<typeof armazem>) => {
  const texto = a.dados.get(CHAVE_PENDENTE);
  return texto === undefined ? null : JSON.parse(texto);
};

const NOME_DA_TRAVA = 'nfse-painel:emissao';

/** navigator.locks de um navegador; duas páginas com o mesmo objeto são duas abas. */
function travas() {
  const emUso = new Set<string>();
  const pedidos: Array<[string, unknown]> = [];
  return {
    emUso,
    pedidos,
    async request(nome: string, opcoes: unknown, fn: (trava: object | null) => unknown) {
      pedidos.push([nome, opcoes]);
      if (emUso.has(nome)) return fn(null);
      emUso.add(nome);
      try { return await fn({ name: nome }); } finally { emUso.delete(nome); }
    },
  };
}

/** `cfg: null` deixa /api/config pendente. `corpo` ausente imita corpo que não é JSON. */
async function pagina({
  cfg = REAL as object | 'falha' | null | Promise<object | 'falha'>,
  respostas = [] as Resposta[],
  storage = armazem(),
  aoPedir = () => {},
  aoConfirmar = () => {},
  pendurar = false,
  escondida = false,
  locks = travas() as Pick<ReturnType<typeof travas>, 'request'> | null,
} = {}) {
  const nos: Record<string, any> = {};
  const vistos = {
    posts: 0, confirmacoes: 0, alertas: 0, navegou: 0, prevenidos: 0, prazo: 0, sinal: false, foco: '',
  };
  const documento: any = {
    activeElement: null,
    getElementById: (id: string) => el(id),
    querySelector: (seletor: string) => {
      if (seletor === 'nav a[data-secao="vendas"]') return { click: () => { vistos.navegou++; } };
      if (seletor === 'section[data-secao="emissao-manual"] h1') return { focus: () => { vistos.foco = 'h1'; } };
      return null;
    },
  };
  const el = (id: string): any => (nos[id] ??= {
    id, textContent: '', className: '', title: '', value: '', style: {}, disabled: false,
    dataset: {} as Record<string, string>,
    closest: () => ({ hidden: escondida }),
    hidden: id === 'ver-a-verificar' || id === 'liberar-emissao',
    attrs: {} as Record<string, string>,
    classes: new Set<string>(),
    classList: { add: (c: string) => el(id).classes.add(c), remove: (c: string) => el(id).classes.delete(c) },
    setAttribute(nome: string, valor: string) { this.attrs[nome] = valor; },
    removeAttribute(nome: string) { delete this.attrs[nome]; },
    addEventListener(_tipo: string, ouvinte: () => void) { this.clicar = ouvinte; },
    focus() { vistos.foco = id; },
  });
  const eventos: Record<string, (e: any) => void> = {};
  const sinal = {};
  let enviar!: (e: object) => Promise<void>;
  const { paginaAtual, reanunciar } = new Function(
    'document', 'fetch', 'console', 'form', 'alert', 'confirm', 'FormData', 'brl', 'carregarResumo', 'filtroStatus', 'carregarPayload',
    'localStorage', 'window', 'AbortSignal', 'navigator',
    'let paginaAtual = 3;\n' +
      trecho('// --- Config ---', '// --- Contadores') +
      trecho('function escreverSeMudou', 'function mostrarAtencao') +
      trecho('let emissaoEmCurso', '// --- Init ---').replace("await import('/painel-payload.mjs')", 'await carregarPayload()') +
      'return { paginaAtual: () => paginaAtual, reanunciar };',
  )(
    documento,
    async (url: string, opcoes?: { signal?: unknown }) => {
      if (url === '/api/config') {
        if (!cfg) return new Promise(() => {});
        const lida = await cfg;
        if (lida === 'falha') return { ok: false, status: 500 };
        return { ok: true, json: async () => lida };
      }
      assert.equal(url, '/api/emitir');
      vistos.posts++;
      vistos.sinal = opcoes?.signal === sinal;
      aoPedir();
      if (pendurar) return new Promise(() => {});
      const resposta = respostas.shift()!;
      if (resposta === 'sem-rede') throw new TypeError('Failed to fetch');
      if (resposta === 'prazo') throw new DOMException('signal timed out', 'TimeoutError');
      return {
        status: resposta.status,
        json: async () => {
          if (resposta.corpo === undefined) throw new SyntaxError('Unexpected token <');
          return resposta.corpo;
        },
      };
    },
    { error() {} },
    { addEventListener: (_tipo: string, ouvinte: typeof enviar) => { enviar = ouvinte; } },
    () => { vistos.alertas++; },
    () => { vistos.confirmacoes++; aoConfirmar(); return true; },
    class { entries() { return [][Symbol.iterator](); } },
    new Intl.NumberFormat('pt-BR', { style: 'currency', currency: 'BRL' }),
    () => {},
    el('filtro-status'),
    async () => ({
      montarPayloadFormulario: () => ({ vServ: 100, tomador: { xNome: 'Sintética', CNPJ: '11444777000161' } }),
    }),
    storage,
    { addEventListener: (tipo: string, ouvinte: (e: any) => void) => { eventos[tipo] = ouvinte; } },
    { timeout: (ms: number) => { vistos.prazo = ms; return sinal; } },
    { locks: locks ?? undefined },
  ) as { paginaAtual: () => number; reanunciar: (id: string) => void };
  await passo();
  /** requestSubmit(), clique e Enter chegam todos como este evento. */
  const submeter = () => enviar({ preventDefault: () => { vistos.prevenidos++; } });
  /** Travado e solto exigem o atributo e a classe que o código usa. */
  const travado = () => {
    const btn = el('btn-emitir');
    const attr = btn.attrs['aria-disabled'] === 'true';
    assert.equal(btn.classes.has('travado'), attr, 'aria-disabled e classe divergem');
    return attr;
  };
  return { el, vistos, submeter, paginaAtual, reanunciar, travado, eventos, documento, storage };
}

const CHAVE = '7'.repeat(50);
const AVISO =
  "Resultado desconhecido: a Nota pode ter sido emitida. Não emita de novo. Confira em Vendas, filtro 'A verificar', e concilie.\n\n" +
  "Se não aparecer lá, olhe também 'Emitindo', 'Emitida' e 'Erro'. Lista vazia não prova que não há Nota: confirme no portal nacional antes de emitir outra.\n\n";
const LIBERAR = "O botão Emitir fica travado. Depois de conferir, use 'Já conferi; liberar a emissão'.";
const INCERTA = AVISO + LIBERAR;
const SEM_GUARDAR = 'Este navegador não guardou a trava: ela não sobrevive a recarregar a página.';
const MOTIVO_TRAVA =
  "Travado: o resultado da última emissão é desconhecido. Confira em Vendas e use 'Já conferi; liberar a emissão'.";
// Data passada: o prazo do pedido já acabou.
const PENDENTE = JSON.stringify({ iniciadaEm: '2026-01-15T18:05:00.000Z', vServ: 100, tomador: 'Sintética', estado: 'incerta' });
const TEXTO_PENDENTE =
  'Última emissão manual (15/01/2026, 15:05, R$ 100,00, Sintética) teve resultado desconhecido. Confira em Vendas antes de emitir de novo.';
const autorizada = { status: 200, corpo: { resultado: 'autorizada', autorizada: true, chaveAcesso: CHAVE } };

test('autorizada: mostra a chave, solta o botão e apaga a trava guardada', async () => {
  const p = await pagina({ respostas: [autorizada] });
  await p.submeter();
  assert.equal(p.el('resultado').textContent, 'NFS-e AUTORIZADA\n\nChave de acesso: ' + CHAVE);
  assert.equal(p.el('resultado').className, 'ok');
  assert.equal(p.travado(), false);
  assert.equal(p.el('ver-a-verificar').hidden, true);
  assert.equal(guardado(p.storage), null);
});

test('rejeitada: códigos e mensagens, nenhuma Nota, e o botão volta a enviar', async () => {
  const rejeicao = {
    status: 200,
    corpo: { resultado: 'rejeitada', autorizada: false, codigosSefin: ['E0116', 'E0714'], mensagensSefin: ['Inscrição inválida'] },
  };
  const p = await pagina({ respostas: [rejeicao, rejeicao] });
  await p.submeter();
  assert.equal(
    p.el('resultado').textContent,
    'NÃO AUTORIZADA pela SEFIN\n\nCódigos: E0116, E0714\nInscrição inválida\n\nNenhuma Nota foi criada; corrija e emita de novo.',
  );
  assert.equal(p.el('resultado').className, 'erro');
  assert.equal(p.travado(), false);
  assert.equal(guardado(p.storage), null);
  assert.equal(p.el('btn-emitir').textContent, 'Emitir NFS-e (produção real)');
  await p.submeter();
  assert.equal(p.vistos.posts, 2);
});

test('rejeitada sem código nem mensagem não deixa linha vazia', async () => {
  const p = await pagina({ respostas: [{ status: 200, corpo: { resultado: 'rejeitada' } }] });
  await p.submeter();
  assert.equal(p.el('resultado').textContent, 'NÃO AUTORIZADA pela SEFIN\n\nNenhuma Nota foi criada; corrija e emita de novo.');
});

test('pré-envio: o motivo do servidor, nada enviado à SEFIN, e o botão solto', async () => {
  for (const [status, dica] of [[400, ''], [403, ' Recarregue a página para renovar a sessão.'], [409, ''], [422, '']] as const) {
    const recusa = { status, corpo: { erro: 'Emissão real desabilitada.' } };
    const p = await pagina({ respostas: [recusa, recusa] });
    await p.submeter();
    assert.equal(
      p.el('resultado').textContent,
      'Emissão não realizada: Emissão real desabilitada.\n\nNada foi enviado à SEFIN.' + dica,
    );
    assert.equal(p.travado(), false, String(status));
    assert.equal(guardado(p.storage), null, String(status));
    await p.submeter();
    assert.equal(p.vistos.posts, 2, String(status));
  }
});

test('incerta, em todas as formas: mesma mensagem, sem "NÃO AUTORIZADA", e um único pedido', async () => {
  const rejeitada = { resultado: 'rejeitada', autorizada: false, chaveAcesso: null };
  const casos: Array<[string, Resposta, string]> = [
    ['200 incerta', { status: 200, corpo: { resultado: 'incerta', autorizada: false, chaveAcesso: null } }, ''],
    ['500 com motivo', { status: 500, corpo: { resultado: 'incerta', erro: 'Venda painel-x ficou para conferência.' } }, '\n\nVenda painel-x ficou para conferência.'],
    ['502 com códigos', { status: 502, corpo: { resultado: 'incerta', erro: 'Falha na emissao', codigosSefin: ['E0714', 'E0116'] } }, '\n\nFalha na emissao\n\nCódigos: E0714, E0116'],
    ['409 depois do envio', { status: 409, corpo: { resultado: 'incerta', erro: 'Conflito de Nota.' } }, '\n\nConflito de Nota.'],
    ['5xx sem resultado', { status: 502, corpo: { erro: 'Bad Gateway' } }, ''],
    ['2xx sem resultado', { status: 200, corpo: { autorizada: false } }, ''],
    ['resultado desconhecido em 4xx', { status: 409, corpo: { resultado: 'outro' } }, ''],
    ['corpo que não é JSON', { status: 200 }, ''],
    ['4xx que não é JSON', { status: 413 }, ''],
    ['403 que não é JSON', { status: 403 }, ''],
    ['corpo JSON null', { status: 400, corpo: null }, ''],
    ['408', { status: 408, corpo: { erro: 'Request Timeout' } }, ''],
    ['404 vazio', { status: 404, corpo: {} }, ''],
    ['401', { status: 401, corpo: { erro: 'x' } }, ''],
    ['corpo em lista', { status: 400, corpo: [] }, ''],
    ['corpo em texto', { status: 409, corpo: 'erro' }, ''],
    ['400 sem erro', { status: 400, corpo: {} }, ''],
    ['erro que não é texto', { status: 422, corpo: { erro: { codigo: 1 } } }, ''],
    ['resultado null', { status: 409, corpo: { resultado: null, erro: 'x' } }, ''],
    ['resultado vazio', { status: 422, corpo: { resultado: '', erro: 'x' } }, ''],
    ['fetch rejeitado', 'sem-rede', ''],
    ['prazo estourado', 'prazo', ''],
    ['autorizada sem chave', { status: 200, corpo: { resultado: 'autorizada', autorizada: true } }, ''],
    ['autorizada com chave curta', { status: 200, corpo: { ...autorizada.corpo, chaveAcesso: '7'.repeat(49) } }, ''],
    ['autorizada com chave que não é texto', { status: 200, corpo: { ...autorizada.corpo, chaveAcesso: [CHAVE] } }, ''],
    ['autorizada com autorizada false', { status: 200, corpo: { ...autorizada.corpo, autorizada: false } }, ''],
    ['autorizada sem o campo autorizada', { status: 200, corpo: { resultado: 'autorizada', chaveAcesso: CHAVE } }, ''],
    ['autorizada fora do 2xx', { status: 500, corpo: autorizada.corpo }, ''],
    ['rejeitada com autorizada true', { status: 200, corpo: { ...rejeitada, autorizada: true } }, ''],
    ['rejeitada com chave', { status: 200, corpo: { ...rejeitada, chaveAcesso: CHAVE } }, ''],
    ['rejeitada fora do 2xx', { status: 502, corpo: rejeitada }, ''],
  ];
  for (const [nome, resposta, detalhe] of casos) {
    const p = await pagina({ respostas: [resposta] });
    await p.submeter();
    assert.equal(p.el('resultado').textContent, INCERTA + detalhe, nome);
    assert.doesNotMatch(p.el('resultado').textContent, /NÃO AUTORIZADA/, nome);
    assert.equal(p.el('resultado').className, 'erro', nome);
    assert.equal(p.travado(), true, nome);
    // aria-disabled, nunca disabled: o foco fica no botão.
    assert.equal(p.el('btn-emitir').disabled, false, nome);
    assert.equal(p.el('btn-emitir').textContent, 'Emitir NFS-e (produção real)', nome);
    assert.equal(p.el('trava-motivo').textContent, MOTIVO_TRAVA, nome);
    assert.equal(p.el('ver-a-verificar').hidden, false, nome);
    assert.equal(p.el('liberar-emissao').hidden, false, nome);
    assert.equal(guardado(p.storage).estado, 'incerta', nome);
    await p.submeter();
    await p.submeter();
    assert.deepEqual([p.vistos.posts, p.vistos.confirmacoes, p.vistos.prevenidos], [1, 1, 3], nome);
    assert.equal(p.vistos.alertas, 0, nome);
  }
});

test('a trava é guardada antes do pedido, só com o nome do Tomador, e o pedido tem prazo de 90 s', async () => {
  const storage = armazem();
  let noPedido: any;
  const p = await pagina({ storage, respostas: [autorizada], aoPedir: () => { noPedido = guardado(storage); } });
  await p.submeter();
  assert.deepEqual(Object.keys(noPedido), ['iniciadaEm', 'vServ', 'tomador']);
  assert.deepEqual([noPedido.vServ, noPedido.tomador], [100, 'Sintética']);
  assert.match(noPedido.iniciadaEm, /^\d{4}-\d{2}-\d{2}T/);
  assert.deepEqual([p.vistos.prazo, p.vistos.sinal], [90_000, true]);
});

test('recarregar com trava guardada mantém o botão travado até "Já conferi"', async () => {
  for (const [nome, valor, texto] of [
    ['incerta', PENDENTE, TEXTO_PENDENTE],
    // Recarga com o pedido no ar: a chave ainda não foi marcada.
    ['pendente', PENDENTE.replace(',"estado":"incerta"', ''), TEXTO_PENDENTE],
    ['valor ilegível', '{', 'Última emissão manual teve resultado desconhecido. Confira em Vendas antes de emitir de novo.'],
  ] as const) {
    const p = await pagina({ storage: armazem(valor), respostas: [autorizada] });
    assert.equal(p.el('resultado').textContent, texto, nome);
    assert.equal(p.travado(), true, nome);
    assert.equal(p.el('trava-motivo').textContent, MOTIVO_TRAVA, nome);
    assert.deepEqual([p.el('ver-a-verificar').hidden, p.el('liberar-emissao').hidden], [false, false], nome);
    await p.submeter();
    assert.deepEqual([p.vistos.posts, p.vistos.confirmacoes], [0, 0], nome);

    p.documento.activeElement = p.el('liberar-emissao');
    p.el('liberar-emissao').clicar();
    assert.equal(p.travado(), false, nome);
    assert.equal(guardado(p.storage), null, nome);
    assert.equal(p.el('resultado').textContent, 'Emissão liberada.', nome);
    assert.equal(p.el('trava-motivo').textContent, '', nome);
    assert.deepEqual([p.el('ver-a-verificar').hidden, p.el('liberar-emissao').hidden], [true, true], nome);
    // O controle some: o foco vai ao botão Emitir, não ao body.
    assert.equal(p.vistos.foco, 'btn-emitir', nome);
    await p.submeter();
    assert.equal(p.vistos.posts, 1, nome);
  }
});

test('liberar com o Emitir desabilitado leva o foco ao título', async () => {
  const p = await pagina({ cfg: { modoSimulacao: true, ambiente: 1 }, storage: armazem(PENDENTE) });
  p.el('btn-emitir').disabled = true;
  p.documento.activeElement = p.el('liberar-emissao');
  p.el('liberar-emissao').clicar();
  assert.equal(p.vistos.foco, 'h1');
});

test('outra aba trava junto e solta quando a chave é apagada', async () => {
  const storage = armazem();
  const outra = await pagina({ storage });
  storage.dados.set(CHAVE_PENDENTE, PENDENTE);
  outra.eventos['storage']!({ key: 'nfse-painel:das-aliquota:2026-11' });
  assert.equal(outra.travado(), false);
  outra.eventos['storage']!({ key: CHAVE_PENDENTE });
  assert.equal(outra.travado(), true);
  assert.equal(outra.el('resultado').textContent, TEXTO_PENDENTE);
  storage.dados.delete(CHAVE_PENDENTE);
  outra.eventos['storage']!({ key: CHAVE_PENDENTE });
  assert.equal(outra.travado(), false);
  // A outra aba pode ter emitido: o texto não pode ser o da liberação manual.
  assert.equal(
    outra.el('resultado').textContent,
    'A emissão em outra aba terminou ou foi liberada. Confira em Vendas antes de emitir: pode já existir uma Nota.',
  );
});

test('pedido ainda no prazo: diz que está em andamento e "Já conferi" não libera', async () => {
  const iniciadaEm = new Date(Date.now() - 30_000).toISOString();
  const storage = armazem(JSON.stringify({ iniciadaEm, vServ: 100, tomador: 'Sintética' }));
  const p = await pagina({ storage });
  assert.match(p.el('resultado').textContent, /^Emissão manual \(.*Sintética\) pode estar em andamento\./);
  p.el('liberar-emissao').clicar();
  assert.equal(p.travado(), true);
  assert.equal(guardado(storage).iniciadaEm, iniciadaEm);
  assert.equal(
    p.el('resultado').textContent,
    "A emissão ainda pode estar em andamento. Aguarde 90 segundos, confira em Vendas (também em 'Emitindo') e tente liberar de novo.",
  );
});

test('resultado já marcado como incerto libera mesmo dentro do prazo', async () => {
  const p = await pagina({ respostas: ['sem-rede'] });
  await p.submeter();
  p.el('liberar-emissao').clicar();
  assert.equal(p.travado(), false);
  assert.equal(guardado(p.storage), null);
});

test('evento de outra aba durante o próprio pedido é ignorado', async () => {
  const storage = armazem();
  const p = await pagina({ storage, pendurar: true });
  void p.submeter();
  await passo();
  p.eventos['storage']!({ key: CHAVE_PENDENTE });
  assert.equal(p.el('resultado').textContent, 'Enviando para a SEFIN Nacional...');
  assert.equal(p.el('liberar-emissao').hidden, true);
});

test('sem gravar a trava antes do pedido, nada é enviado e o botão fica solto', async () => {
  const bloqueado = armazem();
  bloqueado.falha = true;
  // Cota cheia: ler funciona, gravar não.
  const cheio = armazem();
  cheio.setItem = () => { throw new Error('QuotaExceededError'); };
  for (const [nome, storage] of [['bloqueado', bloqueado], ['cota', cheio]] as const) {
    const p = await pagina({ storage, respostas: [autorizada] });
    await p.submeter();
    assert.deepEqual([p.vistos.posts, p.travado()], [0, false], nome);
    assert.equal(
      p.el('resultado').textContent,
      'Não foi possível gravar a trava de emissão neste navegador (armazenamento bloqueado). Nada foi enviado à SEFIN.',
      nome,
    );
    assert.equal(p.el('resultado').className, 'erro', nome);
    assert.equal(p.el('btn-emitir').textContent, '', nome);
  }
  const normal = await pagina({ respostas: [autorizada] });
  await normal.submeter();
  assert.equal(normal.vistos.posts, 1);
});

test('cota cheia só na marca de incerta: a pendente fica e a tela não diz que a trava se perde', async () => {
  const storage = armazem();
  const p = await pagina({
    storage, respostas: ['sem-rede'],
    aoPedir: () => { storage.setItem = () => { throw new Error('QuotaExceededError'); }; },
  });
  await p.submeter();
  assert.equal(p.el('resultado').textContent, INCERTA);
  assert.deepEqual([p.travado(), guardado(storage).tomador], [true, 'Sintética']);
});

test('depois de liberar uma trava só em memória, a próxima volta a obedecer a outra aba', async () => {
  const storage = armazem();
  const p = await pagina({ storage, respostas: ['sem-rede'], aoPedir: () => { storage.falha = true; } });
  await p.submeter();
  p.el('liberar-emissao').clicar();
  storage.falha = false;
  storage.dados.set(CHAVE_PENDENTE, PENDENTE);
  p.eventos['storage']!({ key: CHAVE_PENDENTE });
  storage.dados.delete(CHAVE_PENDENTE);
  p.eventos['storage']!({ key: CHAVE_PENDENTE });
  assert.equal(p.travado(), false);
});

test('chave apagada não limpa o resultado de uma aba que não estava travada', async () => {
  const p = await pagina({ respostas: [autorizada] });
  await p.submeter();
  p.eventos['storage']!({ key: CHAVE_PENDENTE });
  assert.equal(p.el('resultado').textContent, 'NFS-e AUTORIZADA\n\nChave de acesso: ' + CHAVE);
});

test('chave gravada por outra aba durante a confirmação impede o envio, mesmo sem o evento', async () => {
  const storage = armazem();
  const p = await pagina({ storage, aoConfirmar: () => { storage.dados.set(CHAVE_PENDENTE, PENDENTE); } });
  await p.submeter();
  assert.equal(p.vistos.posts, 0);
  assert.equal(p.travado(), true);
  assert.equal(p.el('resultado').textContent, TEXTO_PENDENTE);
});

test('resposta definitiva não apaga a trava de outro envio', async () => {
  const storage = armazem();
  const p = await pagina({ storage, respostas: [autorizada], aoPedir: () => { storage.dados.set(CHAVE_PENDENTE, PENDENTE); } });
  await p.submeter();
  assert.equal(storage.dados.get(CHAVE_PENDENTE), PENDENTE);
});

test('marca de incerta que não grava: trava na memória, avisa, e outra aba não a solta', async () => {
  const storage = armazem();
  const p = await pagina({ storage, respostas: ['sem-rede'], aoPedir: () => { storage.falha = true; } });
  await p.submeter();
  assert.equal(p.el('resultado').textContent, AVISO + SEM_GUARDAR + ' ' + LIBERAR);
  assert.equal(p.travado(), true);
  storage.falha = false;
  // A pendente gravada antes do pedido continua lá: as outras abas ainda a veem.
  assert.equal(guardado(storage).tomador, 'Sintética');
  storage.dados.delete(CHAVE_PENDENTE);
  p.eventos['storage']!({ key: null });
  assert.equal(p.travado(), true);
  await p.submeter();
  assert.equal(p.vistos.posts, 1);
});

test('sair com o pedido no ar pede confirmação; fora dele, não', async () => {
  const p = await pagina({ pendurar: true });
  const sair = () => {
    let pediu = false;
    p.eventos['beforeunload']!({ preventDefault: () => { pediu = true; } });
    return pediu;
  };
  assert.equal(sair(), false);
  void p.submeter();
  await passo();
  assert.equal(sair(), true);
});

test('o botão "A verificar" abre Vendas na primeira página, filtrada e sem busca', async () => {
  const p = await pagina({ respostas: ['sem-rede'] });
  await p.submeter();
  p.el('filtro-q').value = 'resto de busca';
  p.el('ver-a-verificar').clicar();
  assert.deepEqual(
    [p.el('filtro-status').value, p.el('filtro-q').value, p.paginaAtual(), p.vistos.navegou],
    ['a_verificar', '', 1, 1],
  );
  assert.match(html, /<option value="a_verificar">A verificar<\/option>/);
});

test('os dois controles da trava ficam dentro da região viva do resultado', () => {
  const regiao = trecho('<div id="resultado-regiao" role="status">', '</div>');
  assert.match(regiao, /<pre id="resultado"><\/pre>/);
  assert.match(regiao, /<button type="button" [^>]*id="ver-a-verificar" hidden>/);
  assert.match(regiao, /<button type="button" [^>]*id="liberar-emissao" hidden>Já conferi; liberar a emissão<\/button>/);
});

test('requestSubmit antes da configuração, em simulação ou em homologação não envia nem confirma', async () => {
  const falhou = 'A configuração falhou ao carregar; emissão bloqueada. Recarregue a página.';
  for (const [nome, cfg, alertas, texto] of [
    ['configuração pendente', null, 0, 'Configuração ainda não carregada; emissão bloqueada.'],
    ['simulação', { modoSimulacao: true, ambiente: 1 }, 1, ''],
    ['homologação', { modoSimulacao: false, ambiente: 2, recusaModoReal: 'Recusado.' }, 0, ''],
    ['ambiente desconhecido', { modoSimulacao: false }, 0, ''],
    ['configuração incompleta', { ambiente: 1 }, 0, falhou],
    ['configuração com erro HTTP', 'falha', 0, falhou],
  ] as const) {
    const p = await pagina({ cfg });
    await p.submeter();
    assert.deepEqual([p.vistos.posts, p.vistos.confirmacoes, p.vistos.prevenidos], [0, 0, 1], nome);
    assert.deepEqual([p.vistos.alertas, p.el('resultado').textContent], [alertas, texto], nome);
  }
});

test('o aviso de configuração pendente não sobra depois que ela chega ou falha', async () => {
  for (const [cfg, texto] of [
    [REAL, ''],
    ['falha', 'A configuração falhou ao carregar; emissão bloqueada. Recarregue a página.'],
  ] as const) {
    let chegar!: (valor: object | 'falha') => void;
    const p = await pagina({ cfg: new Promise<object | 'falha'>((ok) => { chegar = ok; }) });
    await p.submeter();
    assert.equal(p.el('resultado').textContent, 'Configuração ainda não carregada; emissão bloqueada.');
    chegar(cfg);
    await passo();
    assert.equal(p.el('resultado').textContent, texto);
  }
});

test('configuração pendente não apaga o aviso de uma emissão travada', async () => {
  const p = await pagina({ cfg: null, storage: armazem(PENDENTE) });
  await p.submeter();
  assert.equal(p.el('resultado').textContent, TEXTO_PENDENTE);
});

test('resultado que chega com Emissão manual escondida é anunciado quando a seção aparece', async () => {
  const p = await pagina({ respostas: ['sem-rede'], escondida: true });
  await p.submeter();
  assert.equal(p.el('resultado').dataset['escondido'], '1');
  p.reanunciar('resultado');
  assert.equal(p.el('resultado').textContent, '');
  assert.equal(p.el('resultado').dataset['escondido'], undefined);
  await new Promise((ok) => setTimeout(ok, 150));
  assert.equal(p.el('resultado').textContent, INCERTA);
});

test('resultado visto na hora não é anunciado de novo', async () => {
  const p = await pagina({ respostas: ['sem-rede'] });
  await p.submeter();
  p.reanunciar('resultado');
  assert.equal(p.el('resultado').textContent, INCERTA);
});

test('texto novo cancela o re-anúncio pendente', async () => {
  const p = await pagina({ respostas: ['sem-rede'], escondida: true });
  await p.submeter();
  p.reanunciar('resultado');
  p.el('liberar-emissao').clicar();
  await new Promise((ok) => setTimeout(ok, 150));
  assert.equal(p.el('resultado').textContent, 'Emissão liberada.');
});

test('abrir Emissão manual pede o re-anúncio do resultado', () => {
  const anunciados: string[] = [];
  const secao = {
    dataset: { secao: 'emissao-manual' }, hidden: true,
    getAttribute: () => 'Emissão manual', querySelector: () => ({ focus() {} }),
  };
  new Function(
    'document', 'location', 'reanunciar', 'calarAnuncioDas',
    'let pedidoFechamento = 0; const soltarArquivos = () => {};\n' +
      trecho('let secaoNaTela', "document.querySelectorAll('nav a[data-secao]').forEach(a => {\n  a.addEventListener") +
      'mostrarSecao();',
  )(
    {
      title: '',
      querySelectorAll: (seletor: string) =>
        seletor.startsWith('nav') ? [{ dataset: secao.dataset, setAttribute() {}, removeAttribute() {} }] : [secao],
    },
    { search: '?secao=emissao-manual' },
    (id: string) => anunciados.push(id),
    () => {},
  );
  assert.deepEqual(anunciados, ['resultado']);
});

test('rejeitada com lista inválida é incerta: não estoura e mantém a trava', async () => {
  for (const extra of [
    { codigosSefin: 'E0116' },
    { codigosSefin: [116] },
    { mensagensSefin: 'Inscrição inválida' },
    { mensagensSefin: [{ texto: 'x' }] },
    { codigosSefin: {} },
  ]) {
    const storage = armazem();
    const p = await pagina({ storage, respostas: [{ status: 200, corpo: { resultado: 'rejeitada', ...extra } }] });
    await p.submeter();
    assert.equal(p.el('resultado').textContent, INCERTA, JSON.stringify(extra));
    assert.deepEqual([p.travado(), guardado(storage)?.estado], [true, 'incerta'], JSON.stringify(extra));
  }
  const nulas = await pagina({
    respostas: [{ status: 200, corpo: { resultado: 'rejeitada', codigosSefin: null, mensagensSefin: null } }],
  });
  await nulas.submeter();
  assert.deepEqual([nulas.el('resultado').textContent.split('\n')[0], nulas.travado()], ['NÃO AUTORIZADA pela SEFIN', false]);
});

test('incerta do servidor com códigos que não são lista ainda mostra o aviso', async () => {
  const p = await pagina({ respostas: [{ status: 502, corpo: { resultado: 'incerta', codigosSefin: 'E0116' } }] });
  await p.submeter();
  assert.deepEqual([p.el('resultado').textContent, p.travado()], [INCERTA, true]);
});

test('se escrever o resultado estoura, a trava fica e a tela diz incerta', async () => {
  const storage = armazem();
  const p = await pagina({ storage, respostas: [autorizada] });
  let texto = '';
  Object.defineProperty(p.el('resultado'), 'textContent', {
    get: () => texto,
    set: (novo: string) => {
      if (novo.startsWith('NFS-e AUTORIZADA')) throw new Error('falha ao desenhar');
      texto = novo;
    },
  });
  await p.submeter();
  assert.equal(texto, INCERTA);
  assert.deepEqual([p.travado(), guardado(storage)?.estado], [true, 'incerta']);
});

test('pré-envio que se contradiz é incerta; recusa limpa continua pré-envio', async () => {
  for (const extra of [{ autorizada: true }, { chaveAcesso: CHAVE }]) {
    const p = await pagina({ respostas: [{ status: 403, corpo: { erro: 'Token de sessao invalido', ...extra } }] });
    await p.submeter();
    assert.deepEqual([p.el('resultado').textContent, p.travado()], [INCERTA, true], JSON.stringify(extra));
  }
  const limpa = await pagina({ respostas: [{ status: 403, corpo: { erro: 'Token de sessao invalido' } }] });
  await limpa.submeter();
  assert.match(limpa.el('resultado').textContent, /^Emissão não realizada: Token de sessao invalido/);
  assert.equal(limpa.travado(), false);
});

test('trava do navegador concedida: um pedido só, e ela é segurada enquanto ele está no ar', async () => {
  const locks = travas();
  const p = await pagina({ locks, respostas: [autorizada], aoPedir: () => { assert.ok(locks.emUso.has(NOME_DA_TRAVA)); } });
  await p.submeter();
  assert.equal(p.vistos.posts, 1);
  assert.deepEqual(locks.pedidos, [[NOME_DA_TRAVA, { ifAvailable: true }]]);
  assert.equal(locks.emUso.size, 0);
  assert.equal(p.el('resultado').textContent, 'NFS-e AUTORIZADA\n\nChave de acesso: ' + CHAVE);

  const noAr = travas();
  const pendurada = await pagina({ locks: noAr, pendurar: true });
  void pendurada.submeter();
  await passo();
  assert.deepEqual([pendurada.vistos.posts, noAr.emUso.has(NOME_DA_TRAVA)], [1, true]);
});

test('trava do navegador ocupada: nenhum pedido e o formulário trava', async () => {
  const locks = travas();
  locks.emUso.add(NOME_DA_TRAVA);
  const storage = armazem();
  const p = await pagina({ locks, storage });
  await p.submeter();
  assert.deepEqual([p.vistos.posts, p.travado(), guardado(storage)], [0, true, null]);
  assert.equal(p.el('resultado').textContent, 'Outra aba está emitindo. Confira em Vendas antes de emitir de novo.');
});

test('duas abas que passam juntas pela confirmação mandam um pedido só', async () => {
  const locks = travas();
  // Cada aba com o seu armazém: nenhuma vê ainda o que a outra gravou.
  const um = await pagina({ locks, pendurar: true });
  const dois = await pagina({ locks });
  const primeiro = um.submeter();
  const segundo = dois.submeter();
  void primeiro;
  await segundo;
  assert.deepEqual([um.vistos.posts, dois.vistos.posts, dois.travado()], [1, 0, true]);
  assert.match(dois.el('resultado').textContent, /^Outra aba está emitindo\./);
});

test('sem navigator.locks emite como antes e avisa que falta a proteção entre abas', async () => {
  const aviso = '\n\nEste navegador não protege contra duas abas: não emita em outra ao mesmo tempo.';
  let noPedido = '';
  const p: Awaited<ReturnType<typeof pagina>> = await pagina({
    locks: null, respostas: [autorizada], aoPedir: () => { noPedido = p.el('resultado').textContent; },
  });
  await p.submeter();
  assert.equal(p.vistos.posts, 1);
  assert.equal(noPedido, 'Enviando para a SEFIN Nacional...' + aviso);
  assert.equal(p.el('resultado').textContent, 'NFS-e AUTORIZADA\n\nChave de acesso: ' + CHAVE + aviso);
});

test('pedido de trava que falha não envia nada', async () => {
  const storage = armazem();
  const p = await pagina({ storage, locks: { request: async () => { throw new Error('SecurityError'); } } });
  await p.submeter();
  assert.deepEqual([p.vistos.posts, p.travado(), guardado(storage)], [0, false, null]);
  assert.equal(p.el('resultado').textContent, 'A proteção entre abas falhou; nada foi enviado. Recarregue a página.');
});

test('trava ocupada com a pendente já gravada: mostra os dados dela, e a chave apagada solta a aba', async () => {
  const locks = travas();
  locks.emUso.add(NOME_DA_TRAVA);
  const storage = armazem();
  const p = await pagina({ locks, storage, aoConfirmar: () => { storage.dados.set(CHAVE_PENDENTE, PENDENTE); } });
  await p.submeter();
  assert.deepEqual([p.vistos.posts, p.travado(), p.el('resultado').textContent], [0, true, TEXTO_PENDENTE]);
  storage.dados.delete(CHAVE_PENDENTE);
  p.eventos['storage']!({ key: CHAVE_PENDENTE });
  assert.equal(p.travado(), false);
  assert.match(p.el('resultado').textContent, /pode já existir uma Nota/);
});
