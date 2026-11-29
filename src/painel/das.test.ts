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

test('guia vazia ou zero mostra o esperado, sem veredito', () => {
  const semGuia = { esperado: 54.7, diferenca: null, confere: null };
  assert.deepEqual(conferirDas(1000, 5.47, null), semGuia);
  assert.deepEqual(conferirDas(1000, 5.47, 0), semGuia);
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
  for (const texto of ['abc', '5,4,7', '1,234.56', '12.34,5', '1e3', '.', '5 47']) {
    assert.deepEqual(lerValorGuia(texto), ruim('Digite um número, como 1.234,56.'), texto);
  }
  assert.deepEqual(lerValorGuia('-5'), ruim('O valor não pode ser negativo.'));
  for (const texto of ['10,005', '0.005', '1234.567', '1.234,567']) {
    assert.deepEqual(lerValorGuia(texto), ruim('Use no máximo 2 casas decimais.'), texto);
  }
  assert.deepEqual(lerValorGuia('9999999999999999'), ruim('Valor grande demais.'));
  assert.deepEqual(lerAliquota('cinco'), ruim('Digite um número, como 5,47.'));
  assert.deepEqual(lerAliquota('-1'), ruim('A alíquota não pode ser negativa.'));
  assert.deepEqual(lerAliquota('100,01'), ruim('A alíquota não pode passar de 100%.'));
});

// Recorta o bloco do cartão de painel.html e roda com um DOM falso.
function cartao(storage: object) {
  const html = readFileSync(new URL('./painel.html', import.meta.url), 'utf8').replace(/\r\n/g, '\n');
  const inicio = html.indexOf('// --- Conferência do DAS');
  const fim = html.indexOf("dasAliquota.addEventListener('input'");
  assert.ok(inicio > 0 && fim > inicio, 'bloco do DAS não encontrado');
  const elementos: Record<string, any> = {};
  const el = (id: string) =>
    (elementos[id] ??= { id, value: '', textContent: '', hidden: false, dataset: {}, setAttribute() {} });
  const brl = new Intl.NumberFormat('pt-BR', { style: 'currency', currency: 'BRL' });
  const funcoes = new Function('document', 'localStorage', 'brl', 'modulo', 'console',
    html.slice(inicio, fim) + 'das = modulo; return { abrirDas, mostrarDas, atualizarDas, salvarAliquota };',
  )({ getElementById: el }, storage, brl, { conferirDas, lerAliquota, lerValorGuia }, { warn() {} });
  return { ...funcoes, el };
}

test('o cartão guarda só a alíquota, por competência, e limpa a guia na troca de mês', () => {
  const dados = new Map<string, string>();
  const { abrirDas, mostrarDas, atualizarDas, salvarAliquota, el } = cartao({
    getItem: (k: string) => dados.get(k) ?? null,
    setItem: (k: string, v: string) => dados.set(k, v),
    removeItem: (k: string) => dados.delete(k),
  });
  const resultado = () => el('das-resultado').textContent.replaceAll('\u00a0', ' ');

  abrirDas('2026-10');
  mostrarDas(1000, true, false);
  el('das-aliquota').value = '5,47';
  salvarAliquota();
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
  cheio.salvarAliquota();
  assert.equal(dados.size, 0);

  const bloqueado = cartao({ getItem: cota, setItem: cota, removeItem: cota });
  bloqueado.abrirDas('2026-10');
  bloqueado.el('das-aliquota').value = '5,47';
  bloqueado.salvarAliquota();
  bloqueado.mostrarDas(1000, true, false);
  assert.match(bloqueado.el('das-resultado').textContent, /Informe o valor da guia/);
});

test('o cartão mantém a condição da estimativa escrita', () => {
  const html = readFileSync(new URL('./painel.html', import.meta.url), 'utf8');
  assert.match(html, /Conferência do DAS \(estimativa\)/);
  assert.match(html, /guia deste mês[^<]*regime de competência[^<]*regime de caixa/);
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
