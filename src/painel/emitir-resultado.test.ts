/** Classe de resultado devolvida por POST /api/emitir: SEFIN sempre falsa, banco temporário. */
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import type { Server } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import assert from 'node:assert/strict';

import { createPainelApp, PAINEL_TOKEN_HEADER } from './server.js';
import type { PainelDependencies } from './server.js';
import { ConflitoEmissaoError, initDb } from '../store.js';
import { ErroAntesDoEnvio } from '../emissao-erros.js';
import { buscarChaveNoXmlPorNdps } from '../chave-acesso.js';

const PEDIDO = {
  vServ: 100,
  xDescServ: 'Servico de teste.',
  cTribNac: '080201',
  cNBS: '122051900',
  cIndOp: '100301',
  cClassTrib: '000001',
  tomador: {
    CNPJ: '11444777000161',
    xNome: 'Tomador Sintetico',
    end: { cMun: '3509502', CEP: '13000000', xLgr: 'Rua Exemplo', nro: '100', xBairro: 'Centro' },
  },
};

/** Faz um POST /api/emitir e devolve status, corpo e o status gravado na Venda. */
async function emitir(
  deps: PainelDependencies,
  { pedido = PEDIDO as object, modoReal = true } = {},
): Promise<{ status: number; corpo: Record<string, unknown>; venda: string | undefined }> {
  const root = mkdtempSync(join(tmpdir(), 'nfse-resultado-'));
  const dbPath = join(root, 'emissor.db');
  const modo = process.env['EMITIR_REAL'];
  const { error, warn, log } = console;
  if (modoReal) process.env['EMITIR_REAL'] = '1';
  else delete process.env['EMITIR_REAL'];
  console.error = console.warn = console.log = () => {};
  const app = createPainelApp({
    panelPort: 0,
    dbPath,
    outputDir: join(root, 'arquivos'),
    exigirBundlePatchado: () => {},
    emitirNfse: async () => { throw new Error('emissor não deveria ser chamado'); },
    ...deps,
  });
  const server = await new Promise<Server>((ok) => {
    const s: Server = app.listen(0, '127.0.0.1', () => ok(s));
  });
  try {
    const endereco = server.address();
    assert.ok(endereco && typeof endereco !== 'string');
    const base = `http://127.0.0.1:${endereco.port}`;
    const token = (await fetch(base + '/')).headers.get(PAINEL_TOKEN_HEADER)!;
    const resposta = await fetch(base + '/api/emitir', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', [PAINEL_TOKEN_HEADER]: token },
      body: JSON.stringify(pedido),
    });
    const corpo = (await resposta.json()) as Record<string, unknown>;
    const venda = initDb(dbPath).prepare('SELECT status FROM vendas').get() as { status: string } | undefined;
    return { status: resposta.status, corpo, venda: venda?.status };
  } finally {
    await new Promise((ok) => server.close(ok));
    Object.assign(console, { error, warn, log });
    if (modo === undefined) delete process.env['EMITIR_REAL'];
    else process.env['EMITIR_REAL'] = modo;
    initDb(':memory:');
    rmSync(root, { recursive: true, force: true });
  }
}

const CHAVE = '7'.repeat(50);

test('autorizada: SEFIN autorizou e a chave é conhecida', async () => {
  assert.deepEqual(await emitir({ emitirNfse: async () => ({ chNFSe: CHAVE }) }), {
    status: 200,
    corpo: { resultado: 'autorizada', autorizada: true, chaveAcesso: CHAVE },
    venda: 'emitida',
  });
});

test('autorizada: chave recuperada do XML', async () => {
  const r = await emitir({ emitirNfse: async () => ({}), buscarChaveNoXmlPorNdps: () => CHAVE });
  assert.deepEqual(r.corpo, { resultado: 'autorizada', autorizada: true, chaveAcesso: CHAVE });
});

test('rejeitada: leva os códigos e as mensagens da SEFIN, com documento mascarado', async () => {
  const r = await emitir({
    emitirNfse: async () => ({
      erros: [{ codigo: 'E0116', descricao: 'Inscrição inválida para o CPF 123.456.789-09' }],
      corpo: 'CORPO_SEFIN_SECRETO',
    }),
  });
  assert.deepEqual(r, {
    status: 200,
    corpo: {
      resultado: 'rejeitada',
      autorizada: false,
      chaveAcesso: null,
      codigosSefin: ['E0116'],
      mensagensSefin: ['Inscrição inválida para o CPF 123...09'],
    },
    venda: 'erro',
  });
});

test('rejeitada: descrição no topo da resposta também vira mensagem', async () => {
  const r = await emitir({ emitirNfse: async () => ({ codigo: 'E0116', descricao: 'Município não conveniado' }) });
  assert.deepEqual(r.corpo['mensagensSefin'], ['Município não conveniado']);
});

test('rejeitada: exige prova da SEFIN, um código E#### ou A###, ou cStat diferente de 100', async () => {
  const casos: Array<[object, string[] | undefined]> = [
    [{ codigo: 'E0116' }, ['E0116']],
    [{ erros: [{ codigo: 'A123' }] }, ['A123']],
    [{ cStat: '204' }, undefined],
    [{ response: { cStat: 539 } }, undefined],
  ];
  for (const [resposta, codigos] of casos) {
    const r = await emitir({ emitirNfse: async () => resposta });
    assert.deepEqual(
      [r.corpo['resultado'], r.corpo['codigosSefin'], r.venda],
      ['rejeitada', codigos, 'erro'],
      JSON.stringify(resposta),
    );
  }
});

test('incerta: forma solta de erro, sem código, não libera Retry: a Venda vai para a_verificar', async () => {
  for (const resposta of [
    { error: 'socket hang up' },
    { falha: true },
    { cStat: '100', erros: ['instável'] },
    // Código A### só vale no campo codigo: UUID e endereço não são prova.
    { error: 'x', requestId: '550e8400-e29b-41d4-a716-446655440000' },
    { error: 'x', requestId: '550E8400-E29B-41D4-A716-446655440000' },
    { falha: true, complemento: 'Bloco A101' },
  ]) {
    assert.deepEqual(await emitir({ emitirNfse: async () => resposta }), {
      status: 200,
      corpo: { resultado: 'incerta', autorizada: false, chaveAcesso: null },
      venda: 'a_verificar',
    }, JSON.stringify(resposta));
  }
});

const SO_ALERTA = { alertas: [{ codigo: 'E0001', descricao: 'Aviso informativo' }] };

test('só alerta, com a chave no XML em disco: autorizada', async () => {
  const root = mkdtempSync(join(tmpdir(), 'nfse-alerta-'));
  try {
    mkdirSync(join(root, 'autorizacao'));
    writeFileSync(join(root, 'autorizacao', CHAVE + '.xml'), '<NFSe><infDPS><nDPS>1</nDPS></infDPS></NFSe>');
    // A busca real, apontada para a pasta onde a lib teria gravado o XML.
    const r = await emitir({
      emitirNfse: async () => SO_ALERTA,
      buscarChaveNoXmlPorNdps: (_pasta, ndps) => buscarChaveNoXmlPorNdps(root, ndps),
    });
    assert.deepEqual(r, {
      status: 200,
      corpo: { resultado: 'autorizada', autorizada: true, chaveAcesso: CHAVE, codigosSefin: ['E0001'] },
      venda: 'emitida',
    });
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('só alerta, sem XML: incerta e a_verificar, sem liberar Retry', async () => {
  assert.deepEqual(await emitir({ emitirNfse: async () => SO_ALERTA }), {
    status: 200,
    corpo: { resultado: 'incerta', autorizada: false, chaveAcesso: null, codigosSefin: ['E0001'] },
    venda: 'a_verificar',
  });
});

test('código de alerta não serve de prova para um erro solto', async () => {
  for (const resposta of [
    { error: 'x', alertas: [{ codigo: 'E0001' }] },
    { error: 'x', avisos: [{ codigo: 'A123' }] },
    { error: 'x', alertas: [{ cStat: '204' }] },
    { error: 'x', cStat: 0 },
  ]) {
    const r = await emitir({ emitirNfse: async () => resposta });
    assert.deepEqual([r.corpo['resultado'], r.venda], ['incerta', 'a_verificar'], JSON.stringify(resposta));
  }
});

test('erros com código continuam rejeitada, mesmo com alerta junto', async () => {
  const r = await emitir({ emitirNfse: async () => ({ erros: [{ codigo: 'E0116' }], ...SO_ALERTA }) });
  assert.deepEqual([r.corpo['resultado'], r.corpo['codigosSefin'], r.venda], ['rejeitada', ['E0116'], 'erro']);
});

test('cStat só é prova de recusa quando o valor inteiro é numérico', async () => {
  for (const [cStat, resultado, venda] of [
    ['204', 'rejeitada', 'erro'],
    [204, 'rejeitada', 'erro'],
    ['204-incompleto', 'incerta', 'a_verificar'],
  ] as const) {
    const r = await emitir({ emitirNfse: async () => ({ cStat }) });
    assert.deepEqual([r.corpo['resultado'], r.venda], [resultado, venda], JSON.stringify(cStat));
  }
});

test('cStat ou A### escritos dentro de um texto não são prova de recusa', async () => {
  for (const error of ['falha: {"cStat": 204}', 'falha: {"codigo":"A123"}', 'falha: "cStat":204,', '"codigo":"A123"']) {
    const r = await emitir({ emitirNfse: async () => ({ error }) });
    assert.deepEqual([r.corpo['resultado'], r.venda], ['incerta', 'a_verificar'], error);
  }
});

test('só propriedade real, fora dos alertas, é prova; ciclo não trava a leitura', async () => {
  const ciclo: Record<string, unknown> = { error: 'x' };
  ciclo['eu'] = ciclo;
  for (const [nome, resposta, resultado, venda] of [
    ['número', { cStat: 204 }, 'rejeitada', 'erro'],
    ['texto', { cStat: '204' }, 'rejeitada', 'erro'],
    ['nome em maiúsculas', { error: 'x', CSTAT: ' 204 ' }, 'rejeitada', 'erro'],
    ['A### em lista', { erros: [{ codigo: 'A123' }] }, 'rejeitada', 'erro'],
    ['cStat com sufixo', { cStat: '204-incompleto' }, 'incerta', 'a_verificar'],
    ['cStat fracionário', { cStat: 204.5 }, 'incerta', 'a_verificar'],
    ['cStat só no alerta', { alertas: [{ cStat: 204 }] }, 'incerta', 'a_verificar'],
    ['A### com sufixo', { error: 'x', codigo: 'A123-x' }, 'incerta', 'a_verificar'],
    ['E#### em texto de erro', { error: 'falha local; referência E0116' }, 'incerta', 'a_verificar'],
    ['E#### em lista de textos', { erros: ['E0116 recusado'] }, 'incerta', 'a_verificar'],
    ['E#### no campo Codigo', { erros: [{ Codigo: 'E0116' }] }, 'rejeitada', 'erro'],
    ['ciclo', ciclo, 'incerta', 'a_verificar'],
    // Serializado, este nome termina em "cStat": só a leitura das propriedades o recusa.
    ['aspas no nome do campo', { error: 'x', 'x"cStat': 204 }, 'incerta', 'a_verificar'],
  ] as const) {
    const r = await emitir({ emitirNfse: async () => resposta });
    assert.deepEqual([r.corpo['resultado'], r.venda], [resultado, venda], nome);
  }
});

test('motivo gravado e códigos exibidos saem só da prova; sem prova, os citados seguem para a conciliação', async () => {
  for (const [resposta, motivo, codigos] of [
    [{ erros: [{ codigo: 'e0116', descricao: 'ver E0200' }] }, 'Resposta rejeitada pela SEFIN; códigos: E0116.', ['E0116']],
    [{ error: 'falha; ref E0200', cStat: 204 }, 'Resposta rejeitada pela SEFIN; cStat de recusa.', undefined],
    [{ error: 'x', codigo: 'A123' }, 'Resposta rejeitada pela SEFIN; códigos: A123.', ['A123']],
    [{ error: 'falha local; referência E0116' }, undefined, ['E0116']],
  ] as const) {
    let gravado: string | undefined;
    const r = await emitir({
      emitirNfse: async () => resposta,
      marcarTentativaRejeitada: (_id, m) => { gravado = m; },
    });
    assert.deepEqual([gravado, r.corpo['codigosSefin']], [motivo, codigos], JSON.stringify(resposta));
  }
});

test('chave sob response.data: autorizada', async () => {
  const r = await emitir({ emitirNfse: async () => ({ response: { data: { chNFSe: CHAVE } } }) });
  assert.deepEqual([r.corpo['resultado'], r.corpo['chaveAcesso'], r.venda], ['autorizada', CHAVE, 'emitida']);
});

test('incerta: o motivo gravado da recusa sem prova não fala em autorização', async () => {
  const motivos: string[] = [];
  await emitir({
    emitirNfse: async () => ({ error: 'socket hang up' }),
    marcarTentativaAveriguar: (_id, motivo) => { motivos.push(motivo); },
  });
  assert.deepEqual(motivos, ['Resposta com erro sem código SEFIN; conciliação manual necessária.']);
});

test('rejeitada: Id de DPS e Chave dentro da mensagem saem mascarados', async () => {
  const idDps = '1234567890'.repeat(4) + '12345';
  const chave = '9876543210'.repeat(5);
  const r = await emitir({
    emitirNfse: async () => ({ erros: [{ codigo: 'E0014', descricao: `DPS ${idDps} repete a chave ${chave}.` }] }),
  });
  assert.deepEqual(r.corpo['mensagensSefin'], ['DPS 123...45 repete a chave 987...10.']);
});

test('incerta: sem chave e sem rejeição, a Venda vai para a_verificar', async () => {
  assert.deepEqual(await emitir({ emitirNfse: async () => ({}) }), {
    status: 200,
    corpo: { resultado: 'incerta', autorizada: false, chaveAcesso: null },
    venda: 'a_verificar',
  });
});

test('incerta: falha ao ler o XML autorizado', async () => {
  const r = await emitir({
    emitirNfse: async () => ({}),
    buscarChaveNoXmlPorNdps: () => { throw new Error('EACCES'); },
  });
  assert.deepEqual([r.status, r.corpo['resultado'], r.venda], [200, 'incerta', 'a_verificar']);
});

test('incerta: a transição não foi gravada, mesmo depois de rejeição explícita', async () => {
  const falha = () => { throw new Error('banco indisponível'); };
  for (const deps of [
    { emitirNfse: async () => ({}), marcarTentativaAveriguar: falha },
    { emitirNfse: async () => ({ codigo: 'E0116' }), marcarTentativaRejeitada: falha },
  ]) {
    const r = await emitir(deps);
    assert.deepEqual([r.status, r.corpo['resultado'], r.venda], [500, 'incerta', 'emitindo']);
    assert.match(String(r.corpo['erro']), /ficou para conferência/);
  }
});

test('incerta: erro de rede depois do envio', async () => {
  assert.deepEqual(await emitir({ emitirNfse: async () => { throw new Error('socket hang up'); } }), {
    status: 502,
    corpo: { resultado: 'incerta', erro: 'Falha na emissao' },
    venda: 'a_verificar',
  });
});

test('incerta: conflito ao gravar a Nota autorizada mantém 409, mas não é recusa pré-envio', async () => {
  // O erro que concluirEmissao lança quando a Chave ou o nDPS já está em outra Venda.
  const r = await emitir({
    emitirNfse: async () => { throw new ConflitoEmissaoError('Conflito de Nota para a Venda painel-x.'); },
  });
  assert.deepEqual(r, {
    status: 409,
    corpo: { resultado: 'incerta', erro: 'Conflito de Nota para a Venda painel-x.' },
    venda: 'a_verificar',
  });
});

test('pré-envio: falha certa antes do envio responde 422 com o motivo, sem resultado', async () => {
  const lancar = (mensagem: string) => () => { throw new Error(mensagem); };
  const casos: Array<[PainelDependencies, string, string | undefined]> = [
    [{ emitirNfse: async () => { throw new ErroAntesDoEnvio('Certificado ausente.'); } }, 'Certificado ausente.', 'erro'],
    [{ criarEReservarEmissao: lancar('disco cheio') }, 'disco cheio', undefined],
    [{ exigirBundlePatchado: lancar('Bundle sem o patch.') }, 'Bundle sem o patch.', undefined],
    [{ ambiente: 1, agora: new Date('2026-11-30T12:00:00Z') }, 'NFSE_AMBIENTE=1 recusado', undefined],
  ];
  for (const [deps, motivo, venda] of casos) {
    const r = await emitir(deps);
    assert.deepEqual([r.status, Object.keys(r.corpo), r.venda], [422, ['erro'], venda], motivo);
    assert.ok(String(r.corpo['erro']).startsWith(motivo), String(r.corpo['erro']));
  }
});

test('incerta: falha antes do envio cuja transição não foi gravada continua 500', async () => {
  const r = await emitir({
    emitirNfse: async () => { throw new ErroAntesDoEnvio('Certificado ausente.'); },
    marcarTentativaRejeitada: () => { throw new Error('banco indisponível'); },
  });
  assert.deepEqual([r.status, r.corpo['resultado'], r.venda], [500, 'incerta', 'emitindo']);
});

test('pré-envio: 400 e 409 não levam resultado', async () => {
  const recusas: Array<[number, Awaited<ReturnType<typeof emitir>>]> = [
    [400, await emitir({}, { pedido: { ...PEDIDO, vServ: -1 } })],
    [409, await emitir({}, { modoReal: false })],
    [409, await emitir({ ambiente: 2 })],
    [409, await emitir({ criarEReservarEmissao: () => null })],
    [409, await emitir({ criarEReservarEmissao: () => { throw new ConflitoEmissaoError('Conflito na reserva.'); } })],
  ];
  for (const [status, r] of recusas) {
    assert.equal(r.status, status);
    assert.equal('resultado' in r.corpo, false, JSON.stringify(r.corpo));
    assert.equal(typeof r.corpo['erro'], 'string');
  }
});
