/** Acessibilidade da página do painel: marcação e funções recortadas, com DOM falso. */
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import assert from 'node:assert/strict';

const html = readFileSync(new URL('./painel.html', import.meta.url), 'utf8').replace(/\r\n/g, '\n');
const marcacao = html.slice(html.indexOf('<body>'), html.indexOf('<script>'));

function trecho(de: string, ate: string): string {
  const inicio = html.indexOf(de);
  const fim = html.indexOf(ate, inicio);
  assert.ok(inicio > 0 && fim > inicio, de);
  return html.slice(inicio, fim);
}

test('cada seção tem o próprio h1 focável, e o menu não tem título de página', () => {
  assert.doesNotMatch(trecho('<nav', '</nav>'), /<h\d/);
  for (const titulo of ['Fechamento', 'Vendas', 'Emissão manual']) {
    assert.match(marcacao, new RegExp(`<h1 [^>]*tabindex="-1"[^>]*>${titulo}</h1>`), titulo);
  }
  assert.equal(marcacao.match(/<h1 /g)?.length, 3);
});

test('trocar de seção muda o título e leva o foco ao h1; a carga inicial não mexe no foco', () => {
  const focos: string[] = [];
  const secoes = ['fechamento', 'vendas'].map((nome) => ({
    dataset: { secao: nome },
    hidden: false,
    getAttribute: () => (nome === 'vendas' ? 'Vendas' : 'Fechamento'),
    querySelector: () => ({ focus: () => focos.push(nome) }),
  }));
  const links = secoes.map((s) => ({ dataset: s.dataset, setAttribute() {}, removeAttribute() {} }));
  const documento = { title: '', querySelectorAll: (seletor: string) => (seletor.startsWith('nav') ? links : secoes) };
  const location = { search: '' };
  let reanuncios = 0;
  const mostrar = new Function(
    'document', 'location', 'reanunciarVendas',
    'let pedidoFechamento = 0; const carregarResumo = () => {}, carregarVendas = () => {}, carregarFechamento = () => {}, soltarArquivos = () => {};\n' +
      trecho('let secaoNaTela', "document.querySelectorAll('nav a[data-secao]').forEach(a => {\n  a.addEventListener") +
      'return mostrarSecao;',
  )(documento, location, () => reanuncios++);

  mostrar();
  assert.equal(documento.title, 'Fechamento · Painel NFS-e');
  assert.deepEqual(focos, []);

  location.search = '?secao=vendas';
  mostrar();
  assert.equal(documento.title, 'Vendas · Painel NFS-e');
  assert.deepEqual(focos, ['vendas']);
  assert.equal(reanuncios, 1);

  // Mesma seção de novo (Voltar entre meses, clique no item atual): o foco fica onde está.
  mostrar();
  assert.deepEqual(focos, ['vendas']);
});

/** Nó que conta quantas vezes o texto foi reescrito: reescrever é o que o leitor anuncia. */
function contado() {
  let texto = '';
  const no = {
    escritas: 0,
    hidden: false,
    title: '',
    get textContent() { return texto; },
    set textContent(valor: string) { texto = valor; no.escritas++; },
  };
  return no;
}

test('o selo só reescreve a região viva quando o número muda', () => {
  const nos: Record<string, ReturnType<typeof contado>> = {};
  const mostrarAtencao = new Function(
    'document',
    trecho('function escreverSeMudou', '\nlet pedidoResumo') + 'return mostrarAtencao;',
  )({ getElementById: (id: string) => (nos[id] ??= Object.assign(contado(), { setAttribute() {} })) });

  mostrarAtencao('', '0 vendas precisam de atenção');
  assert.equal(nos['atencao-texto']!.escritas, 0);
  assert.equal(nos['atencao']!.hidden, true);
  mostrarAtencao('3', '3 vendas precisam de atenção');
  mostrarAtencao('3', '3 vendas precisam de atenção');
  assert.equal(nos['atencao-texto']!.escritas, 1);
  assert.equal(nos['atencao-texto']!.textContent, ' (3 vendas precisam de atenção)');
  assert.equal(nos['atencao']!.hidden, false);
  // A região envolve o link: dentro dele, o Chrome tira a contagem do nome do link.
  assert.match(marcacao, /<div role="status" id="atencao-regiao"><a href="\?secao=vendas"[^\n]*id="atencao-texto"><\/span><\/a><\/div>/);
});

test('contagem, estados da tabela, resumo e resultados das ações são regiões vivas', () => {
  for (const id of ['pg-info', 'vendas-aviso', 'resumo-falha', 'res-importar', 'res-simular', 'resultado']) {
    assert.match(marcacao, new RegExp(`id="${id}"[^>]*role="status"`), id);
  }
  // Região persistente fora da tabela: linha inserida junto com a região não é anunciada.
  assert.doesNotMatch(html, /<td colspan="7"/);
});

test('todo campo tem rótulo associado', () => {
  const campos = [...marcacao.matchAll(/<(?:input|select|textarea)\b[^>]*>/g)].map((m) => m[0]);
  assert.ok(campos.length > 15);
  for (const campo of campos) {
    const id = /\bid="([^"]+)"/.exec(campo)?.[1];
    assert.ok(/aria-label=/.test(campo) || (id && marcacao.includes(`<label for="${id}"`)), campo);
  }
});

test('borda de campo tem 3:1 e os rótulos antigos têm acento', () => {
  assert.doesNotMatch(html, /(input|select)[^{}]*\{[^}]*border: 1px solid #c6cad2/);
  for (const antigo of [
    'Acoes', 'Acao', 'Excecao', 'producao', 'Producao', 'Proxima', 'Pagina ', 'relatorio', 'simulacao --', 'Servico', 'servico',
    'Descricao', 'Razao', 'municipio', 'digitos', 'Numero', 'Atribuido', 'Aliquota', 'Competencia =', 'Emissao real',
    'Importacao', 'Simulacao', 'importacao.', 'simulacao.', 'comunicacao', 'NAO AUTORIZADA', 'modo simulacao',
  ]) {
    // Caminhos e ids ficam sem acento; aqui só texto visível, com fronteira de palavra.
    assert.doesNotMatch(html.replace(/\/api\/\S+/g, ''), new RegExp(`(?<![\\w\\\\/-])${antigo}(?![\\w\\\\/-])`), antigo);
  }
});

test('o aviso da emissão manual não afirma emissão real em simulação ou homologação', () => {
  assert.match(marcacao, /Só com emissão real em PRODUÇÃO cada clique em "Emitir" gera um documento fiscal/);
});

test('a página não rola por fora de main: a faixa de ambiente não pode sair da tela', () => {
  // Os .so-leitor são absolutos: sem um ancestral posicionado, esticam o documento.
  assert.match(html, /\n  main \{ position: relative;/);
});

test('Vendas mostra rótulo de status, moeda e data em pt-BR, sem cortar texto', () => {
  assert.match(html, /filtroStatus\.options[^;]*\.find\(o => o\.value === status\)/);
  assert.match(html, /brl\.format\(Number\(v\.valor\)\)/);
  assert.doesNotMatch(html, /toFixed\(2\)/);
  assert.doesNotMatch(html, /slice\(0, ?(30|120)\)/);
});

test('emissão: motivo do botão desabilitado visível, aviso de alíquota na seção e faixa distinta em produção real', () => {
  const secao = trecho('data-secao="emissao-manual" aria-label', '</main>');
  assert.match(secao, /id="aviso-prod"/);
  assert.match(secao, /id="btn-emitir"[^>]*aria-describedby="emitir-motivo"/);
  assert.match(secao, /<p id="emitir-motivo"/);
  assert.match(html, /classList\.add\('real'\)/);
});

test('o título da lista de vendas pode receber o foco', () => {
  assert.match(marcacao, /<h2 id="tabela-titulo" tabindex="-1">Lista de vendas<\/h2>/);
});

/** carregarVendas da página, com DOM e resposta falsos. */
function vendasNaTela(buscar: () => Promise<unknown>) {
  const nos: Record<string, any> = {};
  const el = (id: string) => (nos[id] ??= {
    id, textContent: '', innerHTML: '', className: '', value: '', disabled: false, focado: false,
    focus() { this.focado = true; },
    replaceChildren() { this.innerHTML = ''; },
    querySelectorAll: () => [],
  });
  const escritas: Array<[string, string]> = [];
  for (const id of ['vendas-aviso', 'pg-info']) {
    let texto = '';
    Object.defineProperty(el(id), 'textContent', {
      get: () => texto,
      set: (valor: string) => { texto = valor; escritas.push([id, valor]); },
    });
  }
  const documento = { getElementById: el, activeElement: null as unknown };
  const filtro = { value: '', options: [{ value: '', textContent: '-- todos --' }, { value: 'excecao', textContent: 'Exceção' }] };
  const carregar = new Function(
    'document', 'filtroStatus', 'botoesStatus', 'buscarJson', 'brl', 'console',
    'let paginaAtual = 1, totalPaginas = 1, pedidoVendas = 0; const LIMITE_LEITURA_MS = 1000;\n' +
      trecho('function escreverSeMudou', 'function mostrarAtencao') +
      trecho('function dataDeEmissao', 'function irParaCompetencia') +
      trecho('function badgeStatus', 'function mudarPagina') +
      trecho('function escHtml', '// --- Importar') +
      'return carregarVendas;',
  )(documento, filtro, [], buscar, new Intl.NumberFormat('pt-BR', { style: 'currency', currency: 'BRL' }), { error() {} });
  const rodar = async () => { carregar(1); await new Promise((ok) => setImmediate(ok)); };
  return { el, documento, rodar, escritas, carregar };
}

test('a linha de Venda escapa o texto, usa rótulo, data e valor; vazio e falha são ditos', async () => {
  const hostil = '<img src=x onerror=a()>';
  const linha = { id_venda: 'v', data_venda: '2026-10-28T00:00:00Z', produto: 'P', nome: hostil, valor: 5, status: 'excecao', erro: hostil };
  let resposta: object | null = { vendas: [linha], page: 1, pages: 1, total: 1 };
  const tela = vendasNaTela(async () => { if (!resposta) throw new Error('fora'); return resposta; });

  await tela.rodar();
  const corpo = tela.el('tabela-body').innerHTML;
  assert.doesNotMatch(corpo, /<img/);
  assert.match(corpo, />Exceção</);
  assert.match(corpo, />28\/10\/2026</);
  // O formatador separa o símbolo com espaço não separável (U+00A0).
  assert.match(corpo, />R\$\u00a05,00</);
  assert.match(corpo, /aria-label="Retry da venda de &lt;img src=x onerror=a\(\)&gt;, 28\/10\/2026"/);
  assert.equal(tela.el('vendas-aviso').textContent, '');

  resposta = { vendas: [], page: 1, pages: 0, total: 0 };
  await tela.rodar();
  assert.equal(tela.el('vendas-aviso').textContent, 'Nenhum registro encontrado');
  assert.equal(tela.el('tabela-body').innerHTML, '');

  // Falha com o foco numa seta, que vai desabilitar.
  tela.el('pg-next').disabled = false;
  tela.documento.activeElement = tela.el('pg-next');
  resposta = null;
  await tela.rodar();
  assert.match(tela.el('vendas-aviso').textContent, /^Não foi possível ler as vendas/);
  assert.equal(tela.el('pg-next').disabled, true);
  assert.equal(tela.el('tabela-titulo').focado, true);
});

test('faixa vermelha só em produção real, e o motivo do botão desabilitado fica escrito', async () => {
  for (const [cfg, real, motivo] of [
    [{ modoSimulacao: true, ambiente: 1 }, false, /simulação/],
    [{ modoSimulacao: false, ambiente: 2, recusaModoReal: 'Recusado.' }, false, /NFSE_AMBIENTE=1/],
    [{ modoSimulacao: false, ambiente: 1 }, true, /^$/],
    [null, false, /não foi possível ler o ambiente/],
  ] as const) {
    const classes: string[] = [];
    const nos: Record<string, any> = {};
    const el = (id: string) => (nos[id] ??= { textContent: '', title: '', style: {}, disabled: false, classList: { add: (c: string) => classes.push(c) } });
    new Function('document', 'fetch', 'console', trecho('// --- Config ---', '// --- Contadores'))(
      { getElementById: el, querySelector: () => null },
      async () => ({ ok: cfg !== null, status: 500, json: async () => ({ mensagemAmbiente: 'faixa', ...cfg }) }),
      { error() {} },
    );
    await new Promise((ok) => setImmediate(ok));
    assert.deepEqual(classes, real ? ['real'] : [], JSON.stringify(cfg));
    assert.match(el('emitir-motivo').textContent, motivo, JSON.stringify(cfg));
  }
});

test('os resultados das ações ficam sempre na árvore: região viva em display:none não é anunciada', () => {
  assert.doesNotMatch(html, /(\.acao-resultado|#resultado) \{[^}]*display: none/);
  assert.doesNotMatch(html, /out\.style\.display/);
});

test('erro e "0 registros" repetidos são anunciados de novo a cada ação', async () => {
  let resposta: object | null = null;
  const tela = vendasNaTela(async () => { if (!resposta) throw new Error('fora'); return resposta; });
  const falha = 'Não foi possível ler as vendas. Clique em Atualizar e confira o terminal do painel.';

  await tela.rodar();
  tela.escritas.length = 0;
  await tela.rodar();
  assert.deepEqual(tela.escritas, [['vendas-aviso', 'Carregando...'], ['vendas-aviso', falha]]);

  resposta = { vendas: [], page: 1, pages: 0, total: 0 };
  await tela.rodar();
  tela.escritas.length = 0;
  await tela.rodar();
  assert.deepEqual(tela.escritas, [
    ['vendas-aviso', 'Carregando...'],
    ['pg-info', ''],
    ['pg-info', 'Página 1 de 1 (0 registros)'],
    ['vendas-aviso', 'Nenhum registro encontrado'],
  ]);
});

test('seta que desabilita passa o foco à irmã; sem nenhuma, ao título', () => {
  for (const [focada, semAnterior, semProxima, destino] of [
    ['pg-next', false, true, 'pg-prev'],
    ['pg-prev', true, false, 'pg-next'],
    ['pg-next', true, true, 'tabela-titulo'],
    ['pg-prev', false, true, null],
    ['filtro-q', true, true, null],
  ] as const) {
    const focados: string[] = [];
    const nos: Record<string, any> = {};
    const el = (id: string) => (nos[id] ??= { disabled: false, focus: () => focados.push(id) });
    const ajustar = new Function('document', trecho('function ajustarPaginacao', 'function carregarVendas') + 'return ajustarPaginacao;')(
      { getElementById: el, activeElement: el(focada) },
    );
    ajustar(semAnterior, semProxima);
    assert.deepEqual(focados, destino ? [destino] : [], focada + ' ' + semAnterior + ' ' + semProxima);
    assert.deepEqual([el('pg-prev').disabled, el('pg-next').disabled], [semAnterior, semProxima]);
  }
});

/** doRetry sobre uma tabela falsa: antes e depois são os ids com botão Retry. */
async function retry(
  { antes, depois, clicado, ok = true, foco = 'botao' }:
  { antes: string[]; depois: string[]; clicado: string; ok?: boolean | 'rede'; foco?: 'botao' | 'fora' },
) {
  const focados: string[] = [];
  const botao = (id: string) => ({ dataset: { idVenda: id }, disabled: false, textContent: 'Retry', focus: () => focados.push(id) });
  let botoes = antes.map(botao);
  const clique = botoes.find((b) => b.dataset.idVenda === clicado)!;
  const body = {};
  const documento = {
    body,
    activeElement: (foco === 'botao' ? clique : {}) as unknown,
    querySelectorAll: () => botoes,
    getElementById: () => ({ focus: () => focados.push('titulo') }),
  };
  const doRetry = new Function(
    'document', 'fetch', 'alert', 'carregarVendas', 'carregarResumo',
    "let paginaAtual = 1; const painelToken = '';\n" + trecho('async function doRetry', '// --- Formulario') + 'return doRetry;',
  )(
    documento,
    async () => { if (ok === 'rede') throw new Error('rede'); return { json: async () => ({ ok }) }; },
    () => {},
    async () => {
      await new Promise((pronto) => setImmediate(pronto));
      botoes = depois.map(botao);
      if (foco === 'botao') documento.activeElement = body;
    },
    () => {},
  );
  await doRetry(clique, clicado);
  return focados;
}

test('depois do Retry o foco vai ao Retry da linha seguinte, sem passar pelo título', async () => {
  assert.deepEqual(await retry({ antes: ['a', 'b', 'c'], depois: ['a', 'c'], clicado: 'b' }), ['c']);
  assert.deepEqual(await retry({ antes: ['a', 'b', 'c'], depois: ['a', 'b'], clicado: 'c' }), ['b']);
  // Nenhum vizinho sobrou: o primeiro botão da tabela.
  assert.deepEqual(await retry({ antes: ['a'], depois: ['z'], clicado: 'a' }), ['z']);
  assert.deepEqual(await retry({ antes: ['a'], depois: [], clicado: 'a' }), ['titulo']);
  // Recusado: a linha continua lá e o foco volta a ela.
  assert.deepEqual(await retry({ antes: ['a', 'b'], depois: ['a', 'b'], clicado: 'a', ok: false }), ['a']);
  // Falha de rede é recusa: fica na linha.
  assert.deepEqual(await retry({ antes: ['a', 'b'], depois: ['a', 'b'], clicado: 'a', ok: 'rede' }), ['a']);
  // Quem não estava no botão não tem o foco puxado.
  assert.deepEqual(await retry({ antes: ['a', 'b'], depois: ['b'], clicado: 'a', foco: 'fora' }), []);
});

test('Importar e Simular só devolvem o foco a quem estava no botão e ficou no body', async () => {
  for (const [acao, idBotao] of [['doImportar', 'btn-importar'], ['doSimular', 'btn-simular']] as const) {
    for (const [antes, durante, volta, escondida] of [
      ['botao', 'body', true, false],
      ['fora', 'body', false, true],
      ['botao', 'fora', false, false],
    ] as const) {
      let focou = 0;
      const nos: Record<string, any> = {};
      const el = (id: string) => (nos[id] ??= {
        value: 'x.xlsx', textContent: '', className: '', disabled: false, dataset: {},
        focus: () => focou++, closest: () => ({ hidden: escondida }),
      });
      const lugares: Record<string, unknown> = { botao: el(idBotao), body: {}, fora: {} };
      const documento = { getElementById: el, body: lugares['body'], activeElement: lugares[antes] };
      const rodar = new Function(
        'document', 'fetch', 'alert', 'carregarResumo', 'carregarVendas',
        "let paginaAtual = 1; const painelToken = '';\n" + trecho('// --- Importar', '// --- Retry') + 'return ' + acao + ';',
      )(documento, async () => { documento.activeElement = lugares[durante]; return { json: async () => ({ ok: true }) }; }, () => {}, () => {}, () => {});
      await rodar();
      assert.equal(focou, volta ? 1 : 0, acao + ' ' + antes + ' ' + durante);
      assert.equal(el(idBotao.replace('btn-', 'res-')).dataset.escondido, escondida ? '1' : undefined, acao);
    }
  }
});

test('ao mostrar Vendas, o que foi escrito escondido é limpo e escrito de novo', (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const nos: Record<string, any> = {};
  const el = (id: string) => (nos[id] ??= { textContent: '', dataset: {} });
  el('resumo-falha').textContent = 'Contadores indisponíveis.';
  Object.assign(el('res-importar'), { textContent: 'Importação concluída.', dataset: { escondido: '1' } });
  el('res-simular').textContent = 'Visto antes.';
  const reanunciar = new Function(
    'document', trecho('function escreverSeMudou', 'function mostrarAtencao') + 'return reanunciarVendas;',
  )({ getElementById: el });

  reanunciar();
  // O resumo é escrito de novo pela leitura que a troca de seção dispara.
  assert.equal(el('resumo-falha').textContent, '');
  assert.equal(el('res-importar').textContent, '');
  assert.equal(el('res-simular').textContent, 'Visto antes.');
  t.mock.timers.tick(100);
  assert.equal(el('res-importar').textContent, 'Importação concluída.');
  assert.equal(el('res-importar').dataset.escondido, undefined);
});

test('falha do resumo é anunciada uma vez: com Vendas à vista, a região do selo cala', async () => {
  for (const [vendasEscondida, aoVivo] of [[false, 'off'], [true, 'polite']] as const) {
    const nos: Record<string, any> = {};
    const ordem: string[] = [];
    const el = (id: string) => (nos[id] ??= {
      texto: '', attrs: {} as Record<string, string>,
      get textContent() { return this.texto; },
      set textContent(valor: string) { this.texto = valor; ordem.push(id); },
      setAttribute(nome: string, valor: string) { this.attrs[nome] = valor; ordem.push(id + ' ' + nome); },
    });
    const carregarResumo = new Function(
      'document', 'buscarJson', 'console',
      trecho('function escreverSeMudou', '// O select é a fonte do filtro') + 'return carregarResumo;',
    )(
      {
        getElementById: el,
        querySelector: (seletor: string) => (seletor === 'section[data-secao="vendas"]' ? { hidden: vendasEscondida } : null),
        querySelectorAll: () => [],
      },
      async () => { throw new Error('fora'); },
      { error() {} },
    );
    carregarResumo();
    await new Promise((ok) => setImmediate(ok));
    assert.equal(el('atencao-regiao').attrs['aria-live'], aoVivo);
    assert.ok(ordem.indexOf('atencao-regiao aria-live') < ordem.indexOf('atencao-texto'), ordem.join());
    // O nome do link continua dizendo a falha.
    assert.equal(el('atencao-texto').textContent, ' (Não foi possível ler o resumo das vendas)');
    assert.match(el('resumo-falha').textContent, /^Contadores indisponíveis/);
  }
});

test('leitura de Vendas superada só termina depois que a mais nova está na tela', async () => {
  const respostas: Array<(valor: object) => void> = [];
  const tela = vendasNaTela(() => new Promise((ok) => respostas.push(ok)));
  const pagina = (nome: string) => ({ vendas: [{ nome }], page: 1, pages: 1, total: 1 });

  let terminou = false;
  const primeira = tela.carregar(1).then(() => { terminou = true; });
  tela.carregar(1);
  respostas[0]!(pagina('velha'));
  await new Promise((ok) => setImmediate(ok));
  assert.equal(terminou, false);
  respostas[1]!(pagina('nova'));
  await primeira;
  assert.match(tela.el('tabela-body').innerHTML, />nova</);
});
