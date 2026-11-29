import { test } from 'node:test';
import assert from 'node:assert/strict';
import { once } from 'node:events';
import { readFileSync } from 'node:fs';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';

import { conferirDas, lerAliquota, lerValorGuia } from './das.mjs';
import { createPainelApp } from './server.js';

test('confere dentro da tolerância e exatamente a R$ 0,05, para os dois lados', () => {
  assert.deepEqual(conferirDas(1000, 5.47, 54.7), { esperado: 54.7, diferenca: 0, confere: true });
  assert.deepEqual(conferirDas(1000, 5.47, 54.73), { esperado: 54.7, diferenca: 0.03, confere: true });
  assert.deepEqual(conferirDas(1000, 5.47, 54.75), { esperado: 54.7, diferenca: 0.05, confere: true });
  assert.deepEqual(conferirDas(1000, 5.47, 54.65), { esperado: 54.7, diferenca: -0.05, confere: true });
});

test('diverge a R$ 0,06, com a diferença assinada', () => {
  assert.deepEqual(conferirDas(1000, 5.47, 54.76), { esperado: 54.7, diferenca: 0.06, confere: false });
  assert.deepEqual(conferirDas(1000, 5.47, 54.64), { esperado: 54.7, diferenca: -0.06, confere: false });
  assert.deepEqual(conferirDas(1000, 5.47, 40), { esperado: 54.7, diferenca: -14.7, confere: false });
});

test('o esperado arredonda o meio centavo para longe do zero, sem erro de ponto flutuante', () => {
  // 1,00 × 1,5% = 0,015
  assert.equal(conferirDas(1, 1.5, 1).esperado, 0.02);
  // 1,00 × 1,005% = 0,01005
  assert.equal(conferirDas(1, 1.005, 1).esperado, 0.01);
  // 10,00 × 10,05% = 1,005 (em float, 1.005 * 100 = 100.49999999999999)
  assert.equal(conferirDas(10, 10.05, 1).esperado, 1.01);
});

test('centavos do total, da guia e casas da alíquota não se perdem na conversão', () => {
  assert.equal(conferirDas(1.13, 50, null).esperado, 0.57);
  assert.equal(conferirDas(100, 4.015, null).esperado, 4.02);
  assert.deepEqual(conferirDas(10, 2.9, 0.29), { esperado: 0.29, diferenca: 0, confere: true });
});

test('alíquota vazia ou zero e total zero dão resultado neutro', () => {
  const neutro = { esperado: null, diferenca: null, confere: null };
  assert.deepEqual(conferirDas(1000, null, 54.7), neutro);
  assert.deepEqual(conferirDas(1000, 0, 54.7), neutro);
  assert.deepEqual(conferirDas(0, 5.47, 54.7), neutro);
});

test('só a guia vazia fica sem veredito; guia de R$ 0,00 diverge', () => {
  assert.deepEqual(conferirDas(1000, 5.47, null), { esperado: 54.7, diferenca: null, confere: null });
  assert.deepEqual(conferirDas(1000, 5.47, 0), { esperado: 54.7, diferenca: -54.7, confere: false });
  // Esperado dentro da tolerância não absolve guia zerada.
  assert.deepEqual(conferirDas(1, 5, 0), { esperado: 0.05, diferenca: -0.05, confere: false });
  assert.deepEqual(conferirDas(1, 5, 0.01), { esperado: 0.05, diferenca: -0.04, confere: true });
});

test('entrada não finita ou negativa dá resultado neutro, sem lançar', () => {
  const neutro = { esperado: null, diferenca: null, confere: null };
  for (const ruim of [NaN, Infinity, -Infinity, -1]) {
    assert.deepEqual(conferirDas(ruim, 5.47, 54.7), neutro, `total ${ruim}`);
    assert.deepEqual(conferirDas(1000, ruim, 54.7), neutro, `alíquota ${ruim}`);
    assert.deepEqual(conferirDas(1000, 5.47, ruim), neutro, `guia ${ruim}`);
  }
});

test('lê a entrada em pt-BR, com ponto decimal, milhar, R$ e %', () => {
  const ok = (valor: number | null) => ({ valor, motivo: '' });
  assert.deepEqual(lerAliquota('5,47'), ok(5.47));
  assert.deepEqual(lerAliquota('5.47'), ok(5.47));
  assert.deepEqual(lerAliquota(' 5,47 % '), ok(5.47));
  assert.deepEqual(lerAliquota('5,'), ok(5));
  assert.deepEqual(lerAliquota('100'), ok(100));
  assert.deepEqual(lerValorGuia('1.234,56'), ok(1234.56));
  assert.deepEqual(lerValorGuia('1234,56'), ok(1234.56));
  assert.deepEqual(lerValorGuia('1234.56'), ok(1234.56));
  assert.deepEqual(lerValorGuia('R$ 1.234,56'), ok(1234.56));
  assert.deepEqual(lerValorGuia('1.234'), ok(1234));
  assert.deepEqual(lerValorGuia('1.234.567,8'), ok(1234567.8));
  assert.deepEqual(lerValorGuia(',5'), ok(0.5));
  assert.deepEqual(lerValorGuia(''), ok(null));
  assert.deepEqual(lerValorGuia('   '), ok(null));
  assert.deepEqual(lerAliquota('0'), ok(0));
  assert.deepEqual(lerAliquota(''), ok(null));
  assert.deepEqual(lerAliquota('5.125'), ok(5.125));
});

test('entrada inválida volta sem valor e com o motivo', () => {
  const ruim = (motivo: string) => ({ valor: null, motivo });
  const formatos: [string, string[]][] = [
    ['Digite um número, como 1.234,56.', ['abc', '1e3', '.', '5 47']],
    ['Um número com ponto de milhar não começa com zero.', ['01.234', '00.500,00']],
    ['Vírgula é dos centavos e ponto é do milhar, como 1.234,56.', ['1,234', '10,005', '1,234.56']],
    ['Use uma só vírgula, para os centavos.', ['5,4,7', '1,234,567']],
    ['Confira os pontos de milhar: cada grupo tem 3 dígitos, como 1.234,56.', ['12.34,5', '1.23.456']],
  ];
  for (const [motivo, textos] of formatos) {
    for (const texto of textos) assert.deepEqual(lerValorGuia(texto), ruim(motivo), texto);
  }
  assert.deepEqual(lerValorGuia('-5'), ruim('O valor não pode ser negativo.'));
  assert.deepEqual(lerValorGuia('-R$ 5'), ruim('O valor não pode ser negativo.'));
  for (const texto of ['0,005', '0.005', '1234,567', '1234.567', '1.234,567']) {
    assert.deepEqual(lerValorGuia(texto), ruim('Use no máximo 2 casas decimais.'), texto);
  }
  const alto = 'O valor não pode passar de R$ 1.000.000.000,00.';
  assert.deepEqual(lerValorGuia('1.000.000.000,00'), { valor: 1000000000, motivo: '' });
  for (const texto of ['1.000.000.000,01', '80.000.000.000.000,01', '9999999999999999']) {
    assert.deepEqual(lerValorGuia(texto), ruim(alto), texto);
  }
  assert.deepEqual(lerValorGuia('R$'), ruim('Digite um número, como 1.234,56.'));
  assert.deepEqual(lerAliquota('  %  '), ruim('Digite um número, como 5,47.'));
  assert.deepEqual(lerAliquota('cinco'), ruim('Digite um número, como 5,47.'));
  assert.deepEqual(lerAliquota('-1'), ruim('A alíquota não pode ser negativa.'));
  assert.deepEqual(lerAliquota('100,01'), ruim('A alíquota não pode passar de 100%.'));
  assert.deepEqual(lerAliquota('5,4700006'), ruim('Use no máximo 4 casas decimais.'));
  assert.deepEqual(lerAliquota('5,47251'), ruim('Use no máximo 4 casas decimais.'));
  assert.deepEqual(lerAliquota('5,4725'), { valor: 5.4725, motivo: '' });
  assert.deepEqual(lerAliquota('5,4,7'), ruim('Use um só separador decimal, como 5,47.'));
});

// Recorta o bloco do cartão de painel.html e roda com um DOM falso.
function cartao(storage: object, { semModulo = false } = {}) {
  const html = readFileSync(new URL('./painel.html', import.meta.url), 'utf8').replace(/\r\n/g, '\n');
  const inicio = html.indexOf('// --- Conferência do DAS');
  const fim = html.indexOf("dasAliquota.addEventListener('input'");
  assert.ok(inicio > 0 && fim > inicio, 'bloco do DAS não encontrado');
  const elementos: Record<string, any> = {};
  const el = (id: string) =>
    (elementos[id] ??= { id, value: '', textContent: '', hidden: false, dataset: {}, setAttribute() {} });
  const brl = new Intl.NumberFormat('pt-BR', { style: 'currency', currency: 'BRL' });
  const funcoes = new Function('document', 'localStorage', 'brl', 'modulo', 'console',
    html.slice(inicio, fim) + 'return { abrirDas, mostrarDas, atualizarDas, digitouAliquota, guardarAliquotaDigitada, ligarDas, calarAnuncioDas };',
  )({ getElementById: el }, storage, brl, null, { warn() {} });
  const ligarModulo = () => funcoes.ligarDas({ conferirDas, lerAliquota, lerValorGuia });
  if (!semModulo) ligarModulo();
  return { ...funcoes, ligarModulo, el };
}

// Storage em memória que registra cada escrita e remoção.
function memoria(inicial: [string, string][] = []) {
  const dados = new Map(inicial);
  const mudancas: string[] = [];
  return {
    dados,
    mudancas,
    storage: {
      getItem: (k: string) => dados.get(k) ?? null,
      setItem: (k: string, v: string) => { mudancas.push(`set ${k}`); dados.set(k, v); },
      removeItem: (k: string) => { mudancas.push(`remove ${k}`); dados.delete(k); },
    },
  };
}

const OUTUBRO = 'nfse-painel:das-aliquota:2026-10';

test('carga sem digitação não grava nem apaga, mesmo com valor restaurado pelo navegador', () => {
  const { storage, mudancas } = memoria([[OUTUBRO, '5,47']]);
  const c = cartao(storage, { semModulo: true });
  c.el('das-aliquota').value = '9';
  c.guardarAliquotaDigitada();
  c.abrirDas('2026-10');
  c.ligarModulo();
  c.guardarAliquotaDigitada();
  c.abrirDas('2026-09');
  assert.deepEqual(mudancas, []);
});

test('sem competência, nada é gravado nem apagado', () => {
  const { storage, mudancas } = memoria();
  const c = cartao(storage);
  c.el('das-aliquota').value = '5';
  c.digitouAliquota();
  c.guardarAliquotaDigitada();
  c.el('das-aliquota').value = '';
  c.digitouAliquota();
  c.abrirDas('2026-10');
  assert.deepEqual(mudancas, []);
});

test('o digitado antes de o módulo carregar vai para o mês em que foi digitado, inclusive o campo limpo', () => {
  const { storage, dados } = memoria([[OUTUBRO, '5,47']]);
  const c = cartao(storage, { semModulo: true });
  c.abrirDas('2026-10');
  c.el('das-aliquota').value = '';
  c.digitouAliquota();
  c.abrirDas('2026-09');
  c.el('das-aliquota').value = '6';
  c.digitouAliquota();
  assert.deepEqual([...dados], [[OUTUBRO, '5,47']]);
  // Voltar ao mês mostra o que ainda está pendente, não o valor antigo.
  c.abrirDas('2026-10');
  assert.equal(c.el('das-aliquota').value, '');
  c.abrirDas('2026-09');
  assert.equal(c.el('das-aliquota').value, '6');
  c.ligarModulo();
  assert.deepEqual([...dados], [['nfse-painel:das-aliquota:2026-09', '6']]);
});

test('o mês novo é anunciado depois da pausa, mesmo com o mesmo texto do anterior', (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const c = cartao(memoria().storage);
  const anuncio = () => c.el('das-anuncio').textContent;
  c.abrirDas('2026-10');
  c.mostrarDas(1000, true, false, 0);
  t.mock.timers.tick(500);
  assert.equal(anuncio(), 'Informe a alíquota para ver o DAS esperado.');
  c.abrirDas('2026-09');
  assert.equal(anuncio(), '');
  c.mostrarDas(2000, true, false, 0);
  t.mock.timers.tick(500);
  assert.equal(anuncio(), 'Informe a alíquota para ver o DAS esperado.');
  // O anúncio ainda agendado do mês antigo não sai depois da troca.
  c.mostrarDas(3000, true, false, 0);
  c.abrirDas('2026-08');
  t.mock.timers.tick(500);
  assert.equal(anuncio(), '');
});

test('o que já foi gravado não é regravado no próximo ponto de gravação', () => {
  const { storage, mudancas } = memoria();
  const c = cartao(storage);
  c.abrirDas('2026-10');
  c.el('das-aliquota').value = '6';
  c.digitouAliquota();
  c.guardarAliquotaDigitada();
  c.guardarAliquotaDigitada();
  assert.deepEqual(mudancas, [`set ${OUTUBRO}`]);
});

test('alíquota zero tem texto próprio, diferente do campo vazio', () => {
  const c = cartao(memoria().storage);
  c.mostrarDas(1000, true, false, 0);
  assert.equal(c.el('das-resultado').textContent, 'Informe a alíquota para ver o DAS esperado.');
  c.el('das-aliquota').value = '0,00';
  c.atualizarDas();
  assert.equal(c.el('das-resultado').textContent, 'Alíquota zero: sem DAS esperado.');
  c.mostrarDas(1000, true, false, 1);
  assert.match(c.el('das-resultado').textContent, /^Alíquota zero: sem DAS esperado\. Total incompleto: 1 /);
});

test('o cartão guarda só a alíquota, por competência, e limpa a guia na troca de mês', () => {
  const dados = new Map<string, string>();
  const { abrirDas, mostrarDas, atualizarDas, digitouAliquota, guardarAliquotaDigitada, el } = cartao({
    getItem: (k: string) => dados.get(k) ?? null,
    setItem: (k: string, v: string) => dados.set(k, v),
    removeItem: (k: string) => dados.delete(k),
  });
  const resultado = () => el('das-resultado').textContent.replaceAll('\u00a0', ' ');

  abrirDas('2026-10');
  mostrarDas(1000, true, false);
  el('das-aliquota').value = '5,47';
  digitouAliquota();
  guardarAliquotaDigitada();
  el('das-guia').value = '60';
  atualizarDas();
  assert.match(resultado(), /diverge em R\$ 5,30, guia acima/);
  el('das-guia').value = '50';
  atualizarDas();
  assert.match(resultado(), /diverge em R\$ 4,70, guia abaixo/);
  assert.deepEqual([...dados], [['nfse-painel:das-aliquota:2026-10', '5,47']]);

  abrirDas('2026-09');
  assert.equal(el('das-aliquota').value, '');
  assert.equal(el('das-guia').value, '');
  abrirDas('2026-10');
  assert.equal(el('das-aliquota').value, '5,47');

  mostrarDas(1000, true, true);
  assert.equal(el('das-estimada').hidden, false);
  mostrarDas(0, false, false);
  assert.equal(resultado(), 'Sem resultado: não há Notas nesta competência.');
});

test('localStorage que falha não quebra o cartão nem deixa a alíquota antiga salva', () => {
  const dados = new Map([['nfse-painel:das-aliquota:2026-10', '5,47']]);
  const cota = () => { throw new Error('cota'); };
  const cheio = cartao({ getItem: (k: string) => dados.get(k) ?? null, setItem: cota, removeItem: (k: string) => dados.delete(k) });
  cheio.abrirDas('2026-10');
  cheio.el('das-aliquota').value = '6,10';
  cheio.digitouAliquota();
  cheio.guardarAliquotaDigitada();
  assert.equal(dados.size, 0);

  const bloqueado = cartao({ getItem: cota, setItem: cota, removeItem: cota });
  bloqueado.abrirDas('2026-10');
  bloqueado.el('das-aliquota').value = '5,47';
  bloqueado.digitouAliquota();
  bloqueado.guardarAliquotaDigitada();
  bloqueado.mostrarDas(1000, true, false);
  assert.match(bloqueado.el('das-resultado').textContent, /Informe o valor da guia/);
});

test('digitação inválida não apaga a alíquota guardada; só o campo vazio apaga', () => {
  const dados = new Map<string, string>();
  const { abrirDas, digitouAliquota, guardarAliquotaDigitada, el } = cartao({
    getItem: (k: string) => dados.get(k) ?? null,
    setItem: (k: string, v: string) => dados.set(k, v),
    removeItem: (k: string) => dados.delete(k),
  });
  const digitar = (texto: string) => {
    el('das-aliquota').value = texto;
    digitouAliquota();
    guardarAliquotaDigitada();
    return [...dados.values()];
  };
  abrirDas('2026-10');
  assert.deepEqual(digitar('5,4'), ['5,4']);
  assert.deepEqual(digitar('5,4x'), ['5,4']);
  assert.deepEqual(digitar('%'), ['5,4']);
  assert.deepEqual(digitar(''), []);
});

test('os começos válidos de uma alíquota errada não sobrescrevem a guardada', () => {
  const dados = new Map([['nfse-painel:das-aliquota:2026-10', '5,47']]);
  const { abrirDas, digitouAliquota, guardarAliquotaDigitada, el } = cartao({
    getItem: (k: string) => dados.get(k) ?? null,
    setItem: (k: string, v: string) => dados.set(k, v),
    removeItem: (k: string) => dados.delete(k),
  });
  const digitar = (...passos: string[]) => {
    for (const texto of passos) {
      el('das-aliquota').value = texto;
      digitouAliquota();
    }
  };
  abrirDas('2026-10');
  digitar('5', '54', '547');
  assert.deepEqual([...dados.values()], ['5,47']);
  guardarAliquotaDigitada();
  assert.deepEqual([...dados.values()], ['5,47']);
  // Troca de mês sem "change": o que foi digitado fica no mês em que foi digitado.
  digitar('6');
  abrirDas('2026-09');
  assert.deepEqual([...dados], [['nfse-painel:das-aliquota:2026-10', '6']]);
  // Sem digitação nova, a troca de mês não grava nada.
  dados.set('nfse-painel:das-aliquota:2026-09', '7');
  abrirDas('2026-10');
  assert.equal(dados.get('nfse-painel:das-aliquota:2026-09'), '7');
});

test('total incompleto mostra esperado e diferença, e nunca "confere"', () => {
  const { mostrarDas, atualizarDas, el } = cartao({ getItem: () => null, setItem() {}, removeItem() {} });
  const resultado = () => el('das-resultado').textContent.replaceAll(' ', ' ');
  mostrarDas(1000, true, false, 2);
  el('das-aliquota').value = '5,47';
  for (const [guia, diferenca] of [['54,70', 'R$ 0,00'], ['60', '+R$ 5,30'], ['0', '−R$ 54,70']]) {
    el('das-guia').value = guia;
    atualizarDas();
    assert.equal(
      resultado(),
      `DAS esperado (estimativa): R$ 54,70. Diferença (guia − esperado): ${diferenca}. ` +
        'Total incompleto: 2 Nota(s) sem valor fora da soma; sem veredito.',
    );
    assert.equal(el('das-resultado').dataset.veredito, '');
  }
  el('das-guia').value = '';
  atualizarDas();
  assert.match(resultado(), /54,70\. Total incompleto: 2 .*sem veredito\. Informe o valor da guia\./);
  mostrarDas(0, true, false, 1);
  assert.equal(resultado(), 'Total incompleto: 1 Nota(s) sem valor fora da soma; sem veredito.');
  el('das-guia').value = '0';
  mostrarDas(1000, true, false, 0);
  assert.match(resultado(), /diverge em R\$ 54,70, guia abaixo/);
});

test('o resultado visível muda na hora; o anúncio espera 500 ms sem digitação', (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const { mostrarDas, atualizarDas, el } = cartao({ getItem: () => null, setItem() {}, removeItem() {} });
  const anuncio = () => el('das-anuncio').textContent.replaceAll(' ', ' ');
  mostrarDas(1000000, true, false, 0);
  el('das-aliquota').value = '5,475';
  el('das-guia').value = '54.750';
  atualizarDas();
  assert.match(el('das-resultado').textContent, /confere/);
  assert.equal(el('das-lida').textContent.replaceAll(' ', ' '), 'Guia lida: R$ 54.750,00');
  t.mock.timers.tick(499);
  atualizarDas();
  t.mock.timers.tick(499);
  assert.equal(anuncio(), '');
  t.mock.timers.tick(1);
  assert.match(anuncio(), /confere\. Guia lida: R\$ 54\.750,00$/);
  el('das-guia').value = 'x';
  atualizarDas();
  assert.equal(el('das-lida').textContent, '');
});

test('o cartão mantém a condição da estimativa escrita', () => {
  const html = readFileSync(new URL('./painel.html', import.meta.url), 'utf8');
  assert.match(html, /Conferência do DAS \(estimativa\)/);
  assert.match(html, /guia deste mês[^<]*regime de competência[^<]*regime de caixa/);
  // O DOM falso dos outros testes não vê a marcação nem a chamada que fica fora do recorte.
  assert.match(html, /mes\.notas\.filter\(n => n\.valor == null && !n\.homologacao\)\.length, mes\.orfas, mes\.foraDoTotal,\s*mes\.orfasIndisponiveis, mes\.xmlsNaoLidos\)/);
  assert.match(html, /<p class="das-resultado" id="das-resultado">/);
  assert.match(html, /id="das-anuncio" role="status" aria-live="polite"/);
  assert.match(html, /<p class="das-lida" id="das-lida"><\/p>/);
  assert.match(html, /dasAliquota\.addEventListener\('input', digitouAliquota\)/);
  assert.match(html, /import\('\/das\.mjs'\)\.then\(ligarDas\)/);
  assert.match(html, /dasAliquota\.addEventListener\('change', guardarAliquotaDigitada\)/);
  assert.match(html, /addEventListener\('pagehide', guardarAliquotaDigitada\)/);
});

test('o painel serve o módulo do DAS como JavaScript', async () => {
  const server = createServer(createPainelApp({ panelPort: 0 }));
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  try {
    const { port } = server.address() as AddressInfo;
    const resposta = await fetch(`http://127.0.0.1:${port}/das.mjs`);
    assert.equal(resposta.status, 200);
    assert.match(resposta.headers.get('content-type') ?? '', /^application\/javascript/);
    assert.match(await resposta.text(), /export function conferirDas/);
  } finally {
    server.close();
  }
});

const ORFA = { homologacao: false };

test('órfã de produção suspende o veredito, mesmo com a guia batendo', () => {
  const c = cartao(memoria().storage);
  c.el('das-aliquota').value = '6';
  c.el('das-guia').value = '600';
  c.mostrarDas(10000, true, false, 0, [ORFA]);

  const resultado = c.el('das-resultado');
  assert.equal(resultado.dataset.veredito, '');
  assert.equal(
    resultado.textContent.replace(/\u00a0/g, ' '),
    'DAS esperado (estimativa): R$ 600,00. Diferença (guia − esperado): R$ 0,00. 1 Nota(s) de produção fora do banco nesta competência; sem veredito.',
  );

  c.mostrarDas(10000, true, false, 1, [ORFA, ORFA]);
  assert.match(
    resultado.textContent,
    /Total incompleto: 1 Nota\(s\) sem valor fora da soma; 2 Nota\(s\) de produção fora do banco nesta competência; sem veredito\.$/,
  );
});

test('órfã de homologação e Nota sem data não suspendem o veredito; a sem data ganha uma linha', () => {
  const c = cartao(memoria().storage);
  c.el('das-aliquota').value = '6';
  c.el('das-guia').value = '600';
  c.mostrarDas(10000, true, false, 0, [{ homologacao: true }], 2);

  assert.equal(c.el('das-resultado').dataset.veredito, 'confere');
  assert.equal(c.el('das-fora').hidden, false);
  assert.equal(c.el('das-fora').textContent, '2 Nota(s) sem data válida podem pertencer a este mês.');

  c.mostrarDas(10000, true, false, 0);
  assert.equal(c.el('das-fora').hidden, true);
});

test('mês só de órfãs diz que elas estão fora do banco, não que não há Notas', () => {
  const c = cartao(memoria().storage);
  c.mostrarDas(0, false, false, 0, [ORFA, { homologacao: true }]);

  assert.equal(
    c.el('das-resultado').textContent,
    'Nenhuma Nota no banco nesta competência; 2 fora do banco, não somada(s).',
  );
});

test('a ressalva das Notas sem data é falada junto com o resultado', (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const c = cartao(memoria().storage);
  c.el('das-aliquota').value = '6';
  c.el('das-guia').value = '600';
  c.mostrarDas(10000, true, false, 0, [], 1);
  t.mock.timers.tick(500);

  assert.match(c.el('das-anuncio').textContent, /confere\..*1 Nota\(s\) sem data válida podem pertencer a este mês\.$/);
});

test('busca de órfãs que não rodou suspende o veredito, com ou sem Notas no mês', () => {
  const c = cartao(memoria().storage);
  c.el('das-aliquota').value = '6';
  c.el('das-guia').value = '600';
  c.mostrarDas(10000, true, false, 0, [], 0, 'autorizacao/ é link');

  const resultado = c.el('das-resultado');
  assert.equal(resultado.dataset.veredito, '');
  assert.match(resultado.textContent, /Diferença .*Notas fora do banco não foram procuradas; sem veredito\.$/);

  c.mostrarDas(0, false, false, 0, [], 0, 'autorizacao/ é link');
  assert.equal(
    resultado.textContent,
    'Nenhuma Nota no banco nesta competência; Notas fora do banco não foram procuradas.',
  );
});

test('XML não lido ganha uma linha, falada, e mantém o veredito', (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const c = cartao(memoria().storage);
  c.el('das-aliquota').value = '6';
  c.el('das-guia').value = '600';
  c.mostrarDas(10000, true, false, 0, [], 0, undefined, 2);
  t.mock.timers.tick(500);

  assert.equal(c.el('das-resultado').dataset.veredito, 'confere');
  assert.equal(c.el('das-nao-lidos').hidden, false);
  assert.equal(c.el('das-nao-lidos').textContent, '2 XML(s) não lido(s) podem ser Notas deste mês.');
  assert.match(c.el('das-anuncio').textContent, /2 XML\(s\) não lido\(s\) podem ser Notas deste mês\.$/);

  c.mostrarDas(10000, true, false, 0);
  assert.equal(c.el('das-nao-lidos').hidden, true);
});

test('"sem veredito" fica marcado com ou sem a guia; o resultado completo não', () => {
  const { mostrarDas, atualizarDas, el } = cartao({ getItem: () => null, setItem() {}, removeItem() {} });
  mostrarDas(1000, true, false, 2);
  el('das-aliquota').value = '5,47';
  atualizarDas();
  assert.equal(el('das-resultado').dataset.incompleto, '1');
  el('das-guia').value = '54,70';
  atualizarDas();
  assert.equal(el('das-resultado').dataset.incompleto, '1');
  mostrarDas(1000, true, false, 0);
  assert.equal(el('das-resultado').dataset.incompleto, '');
});

test('"sem veredito" também com alíquota zero e com total zero', () => {
  const { mostrarDas, atualizarDas, el } = cartao({ getItem: () => null, setItem() {}, removeItem() {} });
  mostrarDas(1000, true, false, 1);
  el('das-aliquota').value = '0';
  atualizarDas();
  assert.equal(el('das-resultado').dataset.incompleto, '1');
  mostrarDas(0, true, false, 1);
  assert.equal(el('das-resultado').dataset.incompleto, '1');
});

test('a ressalva de total estimado é falada junto com o veredito', (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const { mostrarDas, atualizarDas, el } = cartao({ getItem: () => null, setItem() {}, removeItem() {} });
  el('das-estimada').textContent = 'O total desta competência é estimado.';
  mostrarDas(1000, true, true, 0);
  el('das-aliquota').value = '5,47';
  el('das-guia').value = '54,70';
  atualizarDas();
  t.mock.timers.tick(500);
  assert.match(el('das-anuncio').textContent, /confere\. O total desta competência é estimado\./);
});

test('o motivo do campo inválido é falado uma vez, no mesmo anúncio do resultado', (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const { mostrarDas, atualizarDas, el } = cartao({ getItem: () => null, setItem() {}, removeItem() {} });
  mostrarDas(1000, true, false, 0);
  el('das-aliquota').value = '600';
  el('das-guia').value = 'abc';
  atualizarDas();
  t.mock.timers.tick(500);
  const falado = el('das-anuncio').textContent;
  assert.equal(falado, 'Sem resultado: corrija o campo marcado. Alíquota: A alíquota não pode passar de 100%. Valor da guia: Digite um número, como 1.234,56.');
  // Uma região só: o motivo visível não é outra região viva.
  const html = readFileSync(new URL('./painel.html', import.meta.url), 'utf8');
  assert.doesNotMatch(html, /id="das-(aliquota|guia)-motivo"[^>]*(role|aria-live)/);
});

test('sair do Fechamento cala o anúncio pendente; na volta o resultado é dito uma vez', (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const { mostrarDas, calarAnuncioDas, el } = cartao({ getItem: () => null, setItem() {}, removeItem() {} });
  const falas: string[] = [];
  let texto = '';
  Object.defineProperty(el('das-anuncio'), 'textContent', {
    get: () => texto,
    set: (valor: string) => { texto = valor; if (valor) falas.push(valor); },
  });

  mostrarDas(0, false, false, 0);
  calarAnuncioDas();
  t.mock.timers.tick(500);
  assert.deepEqual(falas, []);

  // Volta ao mesmo mês, duas vezes: fala em cada volta, uma vez.
  for (const volta of [1, 2]) {
    mostrarDas(0, false, false, 0);
    t.mock.timers.tick(500);
    assert.equal(falas.length, volta);
    calarAnuncioDas();
    assert.equal(texto, '');
  }
  assert.match(falas[0]!, /^Sem resultado: não há Notas nesta competência\./);
});
