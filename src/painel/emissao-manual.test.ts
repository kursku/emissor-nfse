/** Formulário de emissão manual: os trechos de configuração e de envio de painel.html, com DOM e fetch falsos. */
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

type Resposta = { status: number; corpo?: unknown } | 'sem-rede';

const REAL = { modoSimulacao: false, ambiente: 1, mensagemAmbiente: 'faixa' };
const passo = () => new Promise((ok) => setImmediate(ok));

/** `cfg: null` deixa /api/config pendente. `corpo` ausente imita corpo que não é JSON. */
async function pagina({ cfg = REAL as object | null, respostas = [] as Resposta[] } = {}) {
  const nos: Record<string, any> = {};
  const el = (id: string) => (nos[id] ??= {
    textContent: '', className: '', title: '', value: '', style: {}, disabled: false,
    hidden: id === 'ver-a-verificar',
    attrs: {} as Record<string, string>,
    classList: { add() {}, remove() {} },
    setAttribute(nome: string, valor: string) { this.attrs[nome] = valor; },
    removeAttribute(nome: string) { delete this.attrs[nome]; },
    addEventListener(_tipo: string, ouvinte: () => void) { this.clicar = ouvinte; },
  });
  const vistos = { posts: 0, confirmacoes: 0, alertas: 0, navegou: 0, prevenidos: 0 };
  let enviar!: (e: object) => Promise<void>;
  const paginaAtual = new Function(
    'document', 'fetch', 'console', 'form', 'alert', 'confirm', 'FormData', 'brl', 'carregarResumo', 'filtroStatus', 'carregarPayload',
    'let paginaAtual = 3;\n' +
      trecho('// --- Config ---', '// --- Contadores') +
      trecho('let emissaoEmCurso', '// --- Init ---').replace("await import('/painel-payload.mjs')", 'await carregarPayload()') +
      'return () => paginaAtual;',
  )(
    {
      getElementById: el,
      querySelector: (seletor: string) =>
        seletor === 'nav a[data-secao="vendas"]' ? { click: () => { vistos.navegou++; } } : null,
    },
    async (url: string) => {
      if (url === '/api/config') {
        if (!cfg) return new Promise(() => {});
        return { ok: true, json: async () => cfg };
      }
      assert.equal(url, '/api/emitir');
      vistos.posts++;
      const resposta = respostas.shift()!;
      if (resposta === 'sem-rede') throw new TypeError('Failed to fetch');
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
    () => { vistos.confirmacoes++; return true; },
    class { entries() { return [][Symbol.iterator](); } },
    { format: String },
    () => {},
    el('filtro-status'),
    async () => ({ montarPayloadFormulario: () => ({ vServ: 1, tomador: { xNome: 'Sintética' } }) }),
  ) as () => number;
  await passo();
  /** requestSubmit(), clique e Enter chegam todos como este evento. */
  const submeter = () => enviar({ preventDefault: () => { vistos.prevenidos++; } });
  return { el, vistos, submeter, paginaAtual, travado: () => el('btn-emitir').attrs['aria-disabled'] === 'true' };
}

const CHAVE = '7'.repeat(50);
const INCERTA =
  "Resultado desconhecido: a Nota pode ter sido emitida. Não emita de novo. Confira em Vendas, filtro 'A verificar', e concilie.\n\n" +
  "Se não aparecer lá, olhe também 'Emitindo', 'Emitida' e 'Erro'. Lista vazia não prova que não há Nota: confirme no portal nacional antes de emitir outra.\n\n" +
  'O botão Emitir fica travado até você recarregar a página.';

test('autorizada: mostra a chave e solta o botão', async () => {
  const p = await pagina({ respostas: [{ status: 200, corpo: { resultado: 'autorizada', autorizada: true, chaveAcesso: CHAVE } }] });
  await p.submeter();
  assert.equal(p.el('resultado').textContent, 'NFS-e AUTORIZADA\n\nChave de acesso: ' + CHAVE);
  assert.equal(p.el('resultado').className, 'ok');
  assert.equal(p.travado(), false);
  assert.equal(p.el('ver-a-verificar').hidden, true);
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
  for (const status of [400, 403, 409]) {
    const recusa = { status, corpo: { erro: 'Emissão real desabilitada.' } };
    const p = await pagina({ respostas: [recusa, recusa] });
    await p.submeter();
    assert.equal(p.el('resultado').textContent, 'Emissão não realizada: Emissão real desabilitada.\n\nNada foi enviado à SEFIN.');
    assert.equal(p.travado(), false, String(status));
    await p.submeter();
    assert.equal(p.vistos.posts, 2, String(status));
  }
});

test('incerta, em todas as formas: mesma mensagem, sem "NÃO AUTORIZADA", e um único pedido', async () => {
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
    ['corpo JSON null', { status: 400, corpo: null }, ''],
    ['fetch rejeitado', 'sem-rede', ''],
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
    assert.equal(
      p.el('emitir-motivo').textContent,
      'Travado: o resultado da última emissão é desconhecido. Recarregue a página para liberar.',
      nome,
    );
    assert.equal(p.el('ver-a-verificar').hidden, false, nome);
    await p.submeter();
    await p.submeter();
    assert.deepEqual([p.vistos.posts, p.vistos.confirmacoes, p.vistos.prevenidos], [1, 1, 3], nome);
  }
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
  assert.match(html, /<button type="button" [^>]*id="ver-a-verificar" hidden>/);
  assert.match(html, /<option value="a_verificar">A verificar<\/option>/);
});

test('requestSubmit antes da configuração, em simulação ou em homologação não envia nem confirma', async () => {
  for (const [nome, cfg] of [
    ['configuração pendente', null],
    ['simulação', { modoSimulacao: true, ambiente: 1 }],
    ['homologação', { modoSimulacao: false, ambiente: 2, recusaModoReal: 'Recusado.' }],
    ['ambiente desconhecido', { modoSimulacao: false }],
    ['configuração incompleta', { ambiente: 1 }],
  ] as const) {
    const p = await pagina({ cfg });
    await p.submeter();
    assert.deepEqual([p.vistos.posts, p.vistos.confirmacoes, p.vistos.prevenidos], [0, 0, 1], nome);
  }
});
