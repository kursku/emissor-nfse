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
  const mostrar = new Function(
    'document', 'location',
    'let pedidoFechamento = 0; const carregarResumo = () => {}, carregarVendas = () => {}, carregarFechamento = () => {}, soltarArquivos = () => {};\n' +
      trecho('let secaoNaTela', "document.querySelectorAll('nav a[data-secao]').forEach(a => {\n  a.addEventListener") +
      'return mostrarSecao;',
  )(documento, location);

  mostrar();
  assert.equal(documento.title, 'Fechamento · Painel NFS-e');
  assert.deepEqual(focos, []);

  location.search = '?secao=vendas';
  mostrar();
  assert.equal(documento.title, 'Vendas · Painel NFS-e');
  assert.deepEqual(focos, ['vendas']);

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
  )({ getElementById: (id: string) => (nos[id] ??= contado()) });

  mostrarAtencao('', '0 vendas precisam de atenção');
  assert.equal(nos['atencao-texto']!.escritas, 0);
  assert.equal(nos['atencao']!.hidden, true);
  mostrarAtencao('3', '3 vendas precisam de atenção');
  mostrarAtencao('3', '3 vendas precisam de atenção');
  assert.equal(nos['atencao-texto']!.escritas, 1);
  assert.equal(nos['atencao-texto']!.textContent, ' (3 vendas precisam de atenção)');
  assert.equal(nos['atencao']!.hidden, false);
  // A região envolve o link: dentro dele, o Chrome tira a contagem do nome do link.
  assert.match(marcacao, /<div role="status"><a href="\?secao=vendas"[^\n]*id="atencao-texto"><\/span><\/a><\/div>/);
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

test('botão que some ou desabilita entrega o foco em vez de largá-lo no body', () => {
  assert.match(marcacao, /<h2 id="tabela-titulo" tabindex="-1">Lista de vendas<\/h2>/);
  assert.match(trecho('async function doRetry', '// --- Formulario'), /tabela-titulo'\)\.focus\(\{ preventScroll: true \}\)/);
  assert.match(trecho('function carregarVendas', 'function mudarPagina'), /pararPaginacao\('pg-prev'/);
  assert.equal(html.match(/if \(document\.activeElement === document\.body\) btn\.focus\(\{ preventScroll: true \}\);/g)?.length, 2);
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
  const documento = { getElementById: el, activeElement: null as unknown };
  const filtro = { value: '', options: [{ value: '', textContent: '-- todos --' }, { value: 'excecao', textContent: 'Exceção' }] };
  const carregar = new Function(
    'document', 'filtroStatus', 'botoesStatus', 'buscarJson', 'brl', 'dataDeEmissao', 'console',
    'let paginaAtual = 1, totalPaginas = 1, pedidoVendas = 0; const LIMITE_LEITURA_MS = 1000;\n' +
      trecho('function escreverSeMudou', 'function mostrarAtencao') +
      trecho('function badgeStatus', 'function mudarPagina') +
      trecho('function escHtml', '// --- Importar') +
      'return carregarVendas;',
  )(documento, filtro, [], buscar, { format: (v: number) => 'R$ ' + v }, (d: string) => 'dia ' + d, { error() {} });
  const rodar = async () => { carregar(1); await new Promise((ok) => setImmediate(ok)); };
  return { el, documento, rodar };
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
  assert.match(corpo, />dia 2026-10-28</);
  assert.match(corpo, />R\$ 5</);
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
