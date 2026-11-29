/** Classe de resultado devolvida por POST /api/emitir: SEFIN sempre falsa, banco temporário. */
import { mkdtempSync, rmSync } from 'node:fs';
import type { Server } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import assert from 'node:assert/strict';

import { createPainelApp, PAINEL_TOKEN_HEADER } from './server.js';
import type { PainelDependencies } from './server.js';
import { ConflitoEmissaoError, initDb } from '../store.js';
import { ErroAntesDoEnvio } from '../emissao-erros.js';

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

test('incerta: 502 de falha antes do envio segue como os demais 502', async () => {
  // Ver a pergunta aberta no PR do ticket #19: o brief classifica todo 500/502 como incerta.
  const r = await emitir({ emitirNfse: async () => { throw new ErroAntesDoEnvio('Falha antes do envio.'); } });
  assert.deepEqual([r.status, r.corpo['resultado'], r.venda], [502, 'incerta', 'erro']);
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
