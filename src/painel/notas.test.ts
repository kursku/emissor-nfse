/**
 * Rotas de leitura das Notas (Fechamento), exercitadas por HTTP sobre um banco
 * temporário e XMLs sintéticos. Todos os dados são falsos.
 */
import { existsSync, readFileSync, readdirSync } from "node:fs";
import { chmod, mkdir, mkdtemp, rm, symlink, utimes, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { once } from "node:events";
import { DatabaseSync } from "node:sqlite";
import { fileURLToPath } from "node:url";
import { Worker } from "node:worker_threads";
import { test } from "node:test";
import assert from "node:assert/strict";

import { initDb, registrarNota, upsertVenda } from "../store.js";
import { createPainelApp, lerPastaDasNotas } from "./server.js";
import { lerPontas, listarCompetencias, notasDaCompetencia } from "../notas-locais.js";

const MODELO = readFileSync(new URL("../fixtures/danfse-sintetica.xml", import.meta.url), "utf8");

const CHAVE_A = "1".repeat(50);
const CHAVE_B = "2".repeat(50);
const CHAVE_C = "3".repeat(50);
const CHAVE_D = "4".repeat(50);
const CHAVE_E = "5".repeat(50);

interface Xml {
  chave: string;
  nNFSe: string;
  dCompet: string;
  /** Já escapado como vai no XML */
  xNome: string;
  doc: string;
  vServ: string;
  /** 1=produção (padrão aqui), 2=homologação */
  tpAmb?: "1" | "2";
  nDPS?: string;
}

function xmlAutorizado({ chave, nNFSe, dCompet, xNome, doc, vServ, tpAmb = "1", nDPS = "42" }: Xml): string {
  return MODELO
    // O modelo é de homologação.
    .replace("<tpAmb>2</tpAmb>", `<tpAmb>${tpAmb}</tpAmb>`)
    .replace(`Id="NFS${"9".repeat(50)}"`, `Id="NFS${chave}"`)
    .replace("<nNFSe>42</nNFSe>", `<nNFSe>${nNFSe}</nNFSe>`)
    .replace("<dCompet>2026-10-26</dCompet>", `<dCompet>${dCompet}</dCompet>`)
    .replace(/<toma>[\s\S]*<\/toma>/, `<toma>${doc}<xNome>${xNome}</xNome></toma>`)
    .replace("<nDPS>42</nDPS>", `<nDPS>${nDPS}</nDPS>`)
    .replace("<vServ>123.45</vServ>", `<vServ>${vServ}</vServ>`);
}

async function gravarXml(outputDir: string, dados: Xml): Promise<void> {
  await writeFile(join(outputDir, "autorizacao", `${dados.chave}.xml`), xmlAutorizado(dados));
}

function nota(id: string, chave: string, ndps: number, emitidaEm: string, valor: number, nome: string, doc: string): void {
  upsertVenda({ id_venda: id, valor, nome, cpf_cnpj: doc, data_venda: "2026-07-01", status: "emitida" });
  registrarNota({ chave_acesso: chave, ndps, id_venda: id, emitida_em: emitidaEm });
}

/** A, B, E têm XML; C e D não. A Venda de quem tem XML diverge dele de propósito. */
async function semear(dbPath: string, outputDir: string): Promise<void> {
  initDb(dbPath);
  nota("venda-a", CHAVE_A, 11, "2026-10-20T15:00:00.000Z", 999.99, "Nome da Venda A", "52998224725");
  nota("venda-b", CHAVE_B, 12, "2026-09-15T15:00:00.000Z", 888.88, "Nome da Venda B", "52998224725");
  // 01/11 01:30 UTC ainda é 31/10 em São Paulo.
  nota("venda-c", CHAVE_C, 13, "2026-11-01T01:30:00.000Z", 300.05, "Cliente Sem XML", "52998224725");
  nota("venda-d", CHAVE_D, 14, "2026-09-02T15:00:00.000Z", 50, "Outro Sem XML", "11222333000181");
  nota("venda-e", CHAVE_E, 15, "2026-08-10T15:00:00.000Z", 777.77, "Nome da Venda E", "52998224725");
  await mkdir(join(outputDir, "autorizacao"), { recursive: true });
  await gravarXml(outputDir, {
    chave: CHAVE_A,
    nNFSe: "101",
    dCompet: "2026-09-30",
    xNome: "Silva &amp; Filhos &#201;tica &#x3c;ME&#62;",
    doc: "<CNPJ>11444777000161</CNPJ>",
    vServ: "1000.10",
  });
  await gravarXml(outputDir, {
    chave: CHAVE_B,
    nNFSe: "102",
    dCompet: "2026-09-15",
    xNome: "Literal &amp;#201; Dois",
    doc: "<CPF>11144477735</CPF>",
    vServ: "2000.20",
  });
  await gravarXml(outputDir, {
    chave: CHAVE_E,
    nNFSe: "100",
    dCompet: "2026-08-10",
    xNome: "Tomador Agosto",
    doc: "<CPF>11144477735</CPF>",
    vServ: "10.00",
  });
}

interface Ambiente {
  base: string;
  root: string;
  dbPath: string;
  outputDir: string;
}

async function comNotas(
  usar: (ambiente: Ambiente) => Promise<void>,
  preparar: (dbPath: string, outputDir: string) => Promise<void> = semear,
  /** null: o prazo de produção */
  idadeMinimaOrfaMs: number | null = 0,
): Promise<void> {
  const root = await mkdtemp(join(tmpdir(), "nfse-notas-"));
  const dbPath = join(root, "emissor.db");
  const outputDir = join(root, "saida");
  await mkdir(outputDir);
  await preparar(dbPath, outputDir);
  const server = createServer(createPainelApp({
    panelPort: 0, dbPath, outputDir, idadeMinimaOrfaMs: idadeMinimaOrfaMs ?? undefined,
  }));
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  try {
    const { port } = server.address() as AddressInfo;
    await usar({ base: `http://127.0.0.1:${port}`, root, dbPath, outputDir });
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
    initDb(":memory:");
    await rm(root, { recursive: true, force: true });
  }
}

async function json(url: string): Promise<{ status: number; body: any }> {
  const response = await fetch(url);
  return { status: response.status, body: await response.json() };
}

test("competências vêm da mais recente para a mais antiga, com total, quantidade e estimada", async () => {
  await comNotas(async ({ base }) => {
    const { status, body } = await json(`${base}/api/notas/competencias`);

    assert.equal(status, 200);
    assert.deepEqual(body, {
      competencias: [
        { competencia: "2026-10", total: 300.05, quantidade: 1, estimada: true, orfas: 0 },
        { competencia: "2026-09", total: 3050.3, quantidade: 3, estimada: true, orfas: 0 },
        { competencia: "2026-08", total: 10, quantidade: 1, estimada: false, orfas: 0 },
      ],
      foraDoTotal: 0,
      xmlsNaoLidos: 0,
    });
  });
});

test("Notas da competência: XML vence a Venda, entidades decodificadas e documento mascarado", async () => {
  await comNotas(async ({ base, outputDir }) => {
    await writeFile(join(outputDir, `danfse-${CHAVE_B}.pdf`), "%PDF-sintetico %%EOF");

    const { status, body } = await json(`${base}/api/notas?competencia=2026-09`);

    assert.equal(status, 200);
    assert.deepEqual(body, {
      competencia: "2026-09",
      total: 3050.3,
      quantidade: 3,
      orfas: [],
      foraDoTotal: 0, xmlsNaoLidos: 0,
      notas: [
        {
          nNFSe: null,
          ndps: 14,
          chave: CHAVE_D,
          emitidaEm: "2026-09-02T15:00:00.000Z",
          competencia: "2026-09",
          competenciaEstimada: true,
          homologacao: false,
          tomador: "Outro Sem XML",
          documentoMascarado: "112...81",
          valor: 50,
          idVenda: "venda-d",
          temXml: false,
          temPdf: false,
        },
        {
          nNFSe: "102",
          ndps: 12,
          chave: CHAVE_B,
          emitidaEm: "2026-09-15T15:00:00.000Z",
          competencia: "2026-09",
          competenciaEstimada: false,
          homologacao: false,
          tomador: "Literal &#201; Dois",
          documentoMascarado: "111...35",
          valor: 2000.2,
          idVenda: "venda-b",
          temXml: true,
          temPdf: true,
        },
        {
          nNFSe: "101",
          ndps: 11,
          chave: CHAVE_A,
          emitidaEm: "2026-10-20T15:00:00.000Z",
          competencia: "2026-09",
          competenciaEstimada: false,
          homologacao: false,
          tomador: "Silva & Filhos Ética <ME>",
          documentoMascarado: "114...61",
          valor: 1000.1,
          idVenda: "venda-a",
          temXml: true,
          temPdf: false,
        },
      ],
    });
  });
});

test("sem XML a competência é o mês de emissão em São Paulo, marcada como estimada", async () => {
  await comNotas(async ({ base }) => {
    const { body } = await json(`${base}/api/notas?competencia=2026-10`);

    assert.equal(body.total, 300.05);
    assert.equal(body.notas.length, 1);
    assert.equal(body.notas[0].chave, CHAVE_C);
    assert.equal(body.notas[0].competenciaEstimada, true);
    assert.equal(body.notas[0].tomador, "Cliente Sem XML");
    assert.equal(body.notas[0].documentoMascarado, "529...25");
    assert.equal(body.notas[0].valor, 300.05);
  });
});

test("XML ilegível ou de outra chave não é usado: vale a Venda, marcada como estimada", async () => {
  await comNotas(async ({ base, outputDir }) => {
    const pasta = join(outputDir, "autorizacao");
    await writeFile(join(pasta, `${CHAVE_C}.xml`), "<NFSe>quebrado");
    await writeFile(join(pasta, `${CHAVE_D}.xml`), readFileSync(join(pasta, `${CHAVE_B}.xml`)));
    const originalWarn = console.warn;
    const avisos: string[] = [];
    console.warn = (mensagem: string) => { avisos.push(mensagem); };
    try {
      const outubro = (await json(`${base}/api/notas?competencia=2026-10`)).body;
      assert.equal(outubro.notas[0].valor, 300.05);
      assert.equal(outubro.notas[0].competenciaEstimada, true);
      assert.equal(outubro.notas[0].temXml, true);
      const setembro = (await json(`${base}/api/notas?competencia=2026-09`)).body;
      assert.equal(setembro.notas[0].chave, CHAVE_D);
      assert.equal(setembro.notas[0].valor, 50);
      assert.equal(setembro.notas[0].competenciaEstimada, true);
    } finally {
      console.warn = originalWarn;
    }
    assert.ok(avisos.some((aviso) => aviso.includes(CHAVE_C)), "XML quebrado precisa ser avisado");
    assert.ok(avisos.some((aviso) => aviso.includes(CHAVE_D)), "chave divergente precisa ser avisada");
  });
});

test("XML trocado no disco vale na consulta seguinte, e XML removido volta para a Venda", async () => {
  await comNotas(async ({ base, outputDir }) => {
    const url = `${base}/api/notas?competencia=2026-08`;
    assert.equal((await json(url)).body.total, 10);

    await gravarXml(outputDir, {
      chave: CHAVE_E,
      nNFSe: "100",
      dCompet: "2026-08-10",
      xNome: "Tomador Agosto",
      doc: "<CPF>11144477735</CPF>",
      vServ: "1234.56",
    });
    assert.equal((await json(url)).body.total, 1234.56);

    // Mesmo tamanho, outra data de modificação.
    await gravarXml(outputDir, {
      chave: CHAVE_E,
      nNFSe: "100",
      dCompet: "2026-08-10",
      xNome: "Tomador Agosto",
      doc: "<CPF>11144477735</CPF>",
      vServ: "4321.65",
    });
    const depoisDaTroca = new Date("2030-01-01T00:00:00Z");
    await utimes(join(outputDir, "autorizacao", `${CHAVE_E}.xml`), depoisDaTroca, depoisDaTroca);
    assert.equal((await json(url)).body.total, 4321.65);

    await rm(join(outputDir, "autorizacao", `${CHAVE_E}.xml`));
    const depois = (await json(url)).body;
    assert.equal(depois.total, 777.77);
    assert.equal(depois.notas[0].temXml, false);
    assert.equal(depois.notas[0].competenciaEstimada, true);
  });
});

test("XML sem tomador continua valendo: valor e mês do XML, tomador vazio", async () => {
  await comNotas(async ({ base, outputDir }) => {
    const semTomador = xmlAutorizado({
      chave: CHAVE_E,
      nNFSe: "100",
      dCompet: "2026-08-10",
      xNome: "",
      doc: "",
      vServ: "25.00",
    }).replace(/<toma>[\s\S]*<\/toma>/, "");
    await writeFile(join(outputDir, "autorizacao", `${CHAVE_E}.xml`), semTomador);

    const { body } = await json(`${base}/api/notas?competencia=2026-08`);

    assert.equal(body.total, 25);
    assert.equal(body.notas[0].competenciaEstimada, false);
    assert.equal(body.notas[0].tomador, null);
    assert.equal(body.notas[0].documentoMascarado, "");
  });
});

test("Nota sem Venda, valor ilegível e datas incompletas continuam listadas", async () => {
  await comNotas(
    async ({ base }) => {
      const { body } = await json(`${base}/api/notas?competencia=2026-07`);

      assert.equal(body.quantidade, 3);
      assert.equal(body.total, 40);
      assert.deepEqual(
        body.notas.map((n: any) => [n.chave, n.idVenda, n.valor]),
        [
          // Sem data de emissão: vale a data da Venda.
          [CHAVE_C, "venda-texto", null],
          // Data sem hora não pode escorregar para o dia (e mês) anterior.
          [CHAVE_A, null, null],
          [CHAVE_B, "venda-ok", 40],
        ],
      );
    },
    async (dbPath) => {
      initDb(dbPath);
      registrarNota({ chave_acesso: CHAVE_A, ndps: 1, emitida_em: "2026-07-01" });
      upsertVenda({ id_venda: "venda-ok", valor: 40, status: "emitida" });
      registrarNota({ chave_acesso: CHAVE_B, ndps: 2, id_venda: "venda-ok", emitida_em: "2026-07-02T15:00:00.000Z" });
      upsertVenda({ id_venda: "venda-texto", valor: "1.234,56" as unknown as number, data_venda: "2026-07-09", status: "emitida" });
      registrarNota({ chave_acesso: CHAVE_C, ndps: 3, id_venda: "venda-texto", emitida_em: "" });
    },
  );
});

test("a ordem das competências segue o mês do XML, não a ordem de emissão", async () => {
  await comNotas(async ({ base, outputDir }) => {
    // C é a última emitida; o XML dela declara a competência mais antiga.
    await gravarXml(outputDir, {
      chave: CHAVE_C,
      nNFSe: "103",
      dCompet: "2026-01-31",
      xNome: "Tomador Retroativo",
      doc: "<CPF>11144477735</CPF>",
      vServ: "5.00",
    });

    const { body } = await json(`${base}/api/notas/competencias`);

    assert.deepEqual(body.competencias.map((c: any) => c.competencia), ["2026-09", "2026-08", "2026-01"]);
  });
});

test("banco ilegível responde erro, nunca lista vazia", async () => {
  await comNotas(async ({ base, dbPath }) => {
    initDb(":memory:");
    await rm(`${dbPath}-wal`, { force: true });
    await rm(`${dbPath}-shm`, { force: true });
    await writeFile(dbPath, "isto não é um banco SQLite ".repeat(100));
    const originalError = console.error;
    console.error = () => {};
    try {
      for (const rota of ["/api/notas/competencias", "/api/notas?competencia=2026-09"]) {
        const { status, body } = await json(`${base}${rota}`);
        assert.equal(status, 500, rota);
        assert.deepEqual(body, { erro: "Falha ao ler as Notas" }, rota);
      }
    } finally {
      console.error = originalError;
    }
  });
});

test("NFSE_OUTPUT_DIR em branco cai na pasta padrão, como no config", () => {
  const padrao = fileURLToPath(new URL("../../output/nfewizard", import.meta.url));
  assert.equal(lerPastaDasNotas({ NFSE_OUTPUT_DIR: "  " }, "nao-existe"), padrao);
  assert.equal(lerPastaDasNotas({}, "nao-existe"), padrao);
});

test("Nota de homologação aparece marcada e fica fora do total nas duas rotas", async () => {
  await comNotas(
    async ({ base }) => {
      assert.deepEqual((await json(`${base}/api/notas/competencias`)).body.competencias, [
        { competencia: "2026-07", total: 0, quantidade: 0, estimada: false, orfas: 0 },
        { competencia: "2026-06", total: 100.5, quantidade: 1, estimada: false, orfas: 0 },
      ]);

      const junho = (await json(`${base}/api/notas?competencia=2026-06`)).body;
      assert.equal(junho.total, 100.5);
      assert.equal(junho.quantidade, 1);
      assert.deepEqual(
        junho.notas.map((n: any) => [n.chave, n.valor, n.homologacao]),
        [
          [CHAVE_A, 100.5, false],
          [CHAVE_B, 7000, true],
        ],
      );

      const julho = (await json(`${base}/api/notas?competencia=2026-07`)).body;
      assert.equal(julho.total, 0);
      assert.equal(julho.quantidade, 0);
      assert.equal(julho.notas.length, 1);
      assert.equal(julho.notas[0].homologacao, true);
    },
    async (dbPath, outputDir) => {
      initDb(dbPath);
      await mkdir(join(outputDir, "autorizacao"), { recursive: true });
      const comuns = { xNome: "Tomador Sintético", doc: "<CPF>11144477735</CPF>" };
      nota("venda-prod", CHAVE_A, 1, "2026-06-01T15:00:00.000Z", 1, "Venda", "52998224725");
      await gravarXml(outputDir, { ...comuns, chave: CHAVE_A, nNFSe: "1", dCompet: "2026-06-01", vServ: "100.50" });
      nota("venda-homolog", CHAVE_B, 2, "2026-06-02T15:00:00.000Z", 1, "Venda", "52998224725");
      await gravarXml(outputDir, { ...comuns, chave: CHAVE_B, nNFSe: "2", dCompet: "2026-06-02", vServ: "7000.00", tpAmb: "2" });
      nota("venda-so-homolog", CHAVE_C, 3, "2026-07-03T15:00:00.000Z", 1, "Venda", "52998224725");
      await gravarXml(outputDir, { ...comuns, chave: CHAVE_C, nNFSe: "3", dCompet: "2026-07-03", vServ: "9.00", tpAmb: "2" });
    },
  );
});

test("tomador de 120 caracteres volta inteiro e decodificado", async () => {
  await comNotas(async ({ base, outputDir }) => {
    await gravarXml(outputDir, {
      chave: CHAVE_E,
      nNFSe: "100",
      dCompet: "2026-08-10",
      xNome: "Fict&#237;cia &amp; " + "Z".repeat(109),
      doc: "<CPF>11144477735</CPF>",
      vServ: "10.00",
    });

    const { body } = await json(`${base}/api/notas?competencia=2026-08`);

    assert.equal(body.notas[0].tomador, "Fictícia & " + "Z".repeat(109));
    assert.equal(body.notas[0].tomador.length, 120);
  });
});

test("XML ruim que não mudou é lido e avisado uma vez só", async () => {
  await comNotas(async ({ base, outputDir }) => {
    const caminho = join(outputDir, "autorizacao", `${CHAVE_E}.xml`);
    const bom = readFileSync(caminho, "utf8");
    const ruim = bom.replace("<dCompet>2026-08-10</dCompet>", "<dCompet>XXXX-XX-XX</dCompet>");
    const data = new Date("2030-01-01T00:00:00Z");
    const gravar = async (xml: string) => {
      await writeFile(caminho, xml);
      await utimes(caminho, data, data);
    };
    const originalWarn = console.warn;
    const avisos: string[] = [];
    console.warn = (mensagem: string) => { avisos.push(mensagem); };
    try {
      const url = `${base}/api/notas?competencia=2026-08`;
      await gravar(ruim);
      // Consultas simultâneas também fazem um parse só.
      for (const { body } of await Promise.all([json(url), json(url)])) assert.equal(body.total, 777.77);
      // Mesmo tamanho e mesma data: se o XML fosse lido de novo, o total voltaria a ser o dele.
      await gravar(bom);
      assert.equal((await json(url)).body.total, 777.77);
      assert.equal(avisos.filter((aviso) => aviso.includes(CHAVE_E)).length, 1);

      // Data nova: a recusa guardada não vale mais.
      const depois = new Date("2031-01-01T00:00:00Z");
      await utimes(caminho, depois, depois);
      assert.equal((await json(url)).body.total, 10);
    } finally {
      console.warn = originalWarn;
    }
  });
});

test("nome que só o parser estrito recusa não descarta o resto do XML", async () => {
  await comNotas(async ({ base, outputDir }) => {
    await gravarXml(outputDir, {
      chave: CHAVE_E,
      nNFSe: "100",
      dCompet: "2026-08-10",
      xNome: "Alfa & Beta",
      doc: "<CPF>11144477735</CPF>",
      vServ: "25.00",
    });
    const originalWarn = console.warn;
    const avisos: string[] = [];
    console.warn = (mensagem: string) => { avisos.push(mensagem); };
    try {
      const { body } = await json(`${base}/api/notas?competencia=2026-08`);

      assert.equal(body.total, 25);
      assert.equal(body.notas[0].competenciaEstimada, false);
      assert.equal(body.notas[0].tomador, "Alfa & Beta");
    } finally {
      console.warn = originalWarn;
    }
    assert.equal(avisos.filter((aviso) => aviso.includes(CHAVE_E)).length, 1);
  });
});

test("o Fechamento marca a homologação, mostra o mês só dela e rotula cada opção com o próprio resumo", () => {
  const html = readFileSync(new URL("./painel.html", import.meta.url), "utf8");
  assert.match(html, /if \(nota\.homologacao\) \{[\s\S]*?'homologação, fora do total'[\s\S]*?valor\.append\([^;]*selo\)/);
  assert.match(html, /if \(mes\.notas\.length === 0\)/);
  assert.match(html, /rotuloDaCompetencia\(c, lista\.find\(r => r\.competencia === c\)\)/);
});

test("a opção do seletor mostra mês, total e quantidade da competência", () => {
  const html = readFileSync(new URL("./painel.html", import.meta.url), "utf8").replace(/\r\n/g, "\n");
  const fonte = /function rotuloDaCompetencia[\s\S]*?\n}\n/.exec(html)?.[0];
  assert.ok(fonte, "rotuloDaCompetencia não encontrada");
  const brl = new Intl.NumberFormat("pt-BR", { style: "currency", currency: "BRL" });
  const rotulo = new Function("brl", `${fonte}return rotuloDaCompetencia;`)(brl);

  assert.equal(
    rotulo("2026-11", { total: 1234, quantidade: 5, estimada: false }),
    "nov/2026 · R$\u00a01.234,00 · 5 notas",
  );
  assert.equal(
    rotulo("2026-05", { total: 0.5, quantidade: 1, estimada: true }),
    "mai/2026 · R$\u00a00,50 · 1 nota (estimada)",
  );
  assert.equal(rotulo("2020-01", undefined), "jan/2020");
  assert.equal(
    rotulo("2026-04", { total: 0, quantidade: 0, estimada: false, orfas: 2 }),
    "abr/2026 · R$\u00a00,00 · 0 notas · 2 fora do banco",
  );
});

async function comAvisos(usar: () => Promise<void>): Promise<string[]> {
  const originalWarn = console.warn;
  const avisos: string[] = [];
  console.warn = (mensagem: string) => { avisos.push(mensagem); };
  try {
    await usar();
  } finally {
    console.warn = originalWarn;
  }
  return avisos;
}

test("data que não é ISO real nunca vira competência nem é adivinhada", async () => {
  await comNotas(
    async ({ base }) => {
      const avisos = await comAvisos(async () => {
        assert.deepEqual((await json(`${base}/api/notas/competencias`)).body, {
          competencias: [{ competencia: "2026-07", total: 60, quantidade: 3, estimada: true, orfas: 0 }],
          // nDPS 1, 3, 6 e 7 não têm data aceita.
          foraDoTotal: 4,
          xmlsNaoLidos: 0,
        });
      });

      // Sem nenhuma data legível: fora da tela, com aviso.
      assert.ok(avisos.some((aviso) => aviso.includes("fora do Fechamento, nDPS 1")), "mês 25 e 13");
      assert.ok(avisos.some((aviso) => aviso.includes("fora do Fechamento, nDPS 3")), "data com espaços");
      // Caiu para a data da Venda, mas a data recusada é avisada.
      assert.ok(avisos.some((aviso) => aviso.includes("emitida_em ilegível") && aviso.includes("nDPS 2")), "DD/MM/AAAA");
      assert.ok(avisos.some((aviso) => aviso.includes("data_venda ilegível") && aviso.includes("nDPS 3")), "30/02");
      assert.ok(avisos.some((aviso) => aviso.includes("fora do Fechamento, nDPS 6")), "hora sem fuso");
      assert.ok(avisos.some((aviso) => aviso.includes("fora do Fechamento, nDPS 7")), "hora 25");

      // Data recusada não chega à tela, para não ser exibida como se valesse.
      const { body } = await json(`${base}/api/notas?competencia=2026-07`);
      assert.deepEqual(
        body.notas.map((n: any) => [n.ndps, n.emitidaEm]),
        [
          [5, "2026-07-04T15:00:00Z"],
          [4, "2026-07-31T23:00:00-03:00"],
          [2, null],
        ],
      );
      assert.ok(avisos.some((aviso) => aviso.includes("dCompet") && aviso.includes(CHAVE_E)), "mês 13 no XML");
    },
    async (dbPath, outputDir) => {
      initDb(dbPath);
      upsertVenda({ id_venda: "venda-mes", valor: 1, data_venda: "2026-25-09", status: "emitida" });
      registrarNota({ chave_acesso: CHAVE_A, ndps: 1, id_venda: "venda-mes", emitida_em: "2026-13-01" });
      upsertVenda({ id_venda: "venda-br", valor: 10, data_venda: "2026-07-02", status: "emitida" });
      registrarNota({ chave_acesso: CHAVE_B, ndps: 2, id_venda: "venda-br", emitida_em: "30/09/2026" });
      upsertVenda({ id_venda: "venda-espacos", valor: 1, data_venda: "2026-02-30", status: "emitida" });
      registrarNota({ chave_acesso: CHAVE_C, ndps: 3, id_venda: "venda-espacos", emitida_em: " 2026-07-01 " });
      upsertVenda({ id_venda: "venda-offset", valor: 20, status: "emitida" });
      registrarNota({ chave_acesso: CHAVE_D, ndps: 4, id_venda: "venda-offset", emitida_em: "2026-07-31T23:00:00-03:00" });
      registrarNota({ chave_acesso: "6".repeat(50), ndps: 6, emitida_em: "2026-07-01T10:00:00" });
      registrarNota({ chave_acesso: "7".repeat(50), ndps: 7, emitida_em: "2026-07-01T25:00:00Z" });
      upsertVenda({ id_venda: "venda-xml", valor: 30, status: "emitida" });
      registrarNota({ chave_acesso: CHAVE_E, ndps: 5, id_venda: "venda-xml", emitida_em: "2026-07-04T15:00:00Z" });
      await mkdir(join(outputDir, "autorizacao"), { recursive: true });
      await gravarXml(outputDir, {
        chave: CHAVE_E,
        nNFSe: "5",
        dCompet: "2026-13-10",
        xNome: "Tomador Sintético",
        doc: "<CPF>11144477735</CPF>",
        vServ: "999.00",
      });
    },
  );
});

test("dCompet com dia que não existe no calendário cai para a Venda, como estimada", async () => {
  await comNotas(
    async ({ base }) => {
      const avisos = await comAvisos(async () => {
        assert.deepEqual((await json(`${base}/api/notas/competencias`)).body.competencias, [
          { competencia: "2026-07", total: 30, quantidade: 2, estimada: true, orfas: 0 },
        ]);
      });
      const { body } = await json(`${base}/api/notas?competencia=2026-07`);
      assert.deepEqual(
        body.notas.map((n: any) => [n.ndps, n.competenciaEstimada, n.valor, n.temXml]),
        [
          [1, true, 10, true],
          [2, true, 20, true],
        ],
      );
      for (const chave of [CHAVE_A, CHAVE_B]) {
        assert.ok(avisos.some((aviso) => aviso.includes("dCompet") && aviso.includes(chave)), chave);
      }
    },
    async (dbPath, outputDir) => {
      initDb(dbPath);
      nota("venda-iso", CHAVE_A, 1, "2026-07-05T15:00:00.000Z", 10, "Venda", "52998224725");
      nota("venda-br", CHAVE_B, 2, "2026-07-06T15:00:00.000Z", 20, "Venda", "52998224725");
      await mkdir(join(outputDir, "autorizacao"), { recursive: true });
      const comuns = { xNome: "Tomador Sintético", doc: "<CPF>11144477735</CPF>", vServ: "999.00" };
      await gravarXml(outputDir, { ...comuns, chave: CHAVE_A, nNFSe: "1", dCompet: "2026-02-30" });
      // Fora do ISO o parser do DANFSe devolve o texto como veio.
      await gravarXml(outputDir, { ...comuns, chave: CHAVE_B, nNFSe: "2", dCompet: "31/02/2026" });
    },
  );
});

/** Notas sem XML em 2026-07, uma por valor de Venda. */
function seValores(...valores: number[]) {
  return async (dbPath: string): Promise<void> => {
    initDb(dbPath);
    valores.forEach((valor, i) => {
      nota(`venda-${i}`, String(i + 1).repeat(50), i + 1, `2026-07-0${i + 1}T15:00:00.000Z`, valor, "Venda", "52998224725");
    });
  };
}

test("cada valor é arredondado uma vez e o total soma o que as linhas mostram", async () => {
  await comNotas(async ({ base }) => {
    const { body } = await json(`${base}/api/notas?competencia=2026-07`);

    assert.deepEqual(body.notas.map((n: any) => n.valor), [1.01, 2.01]);
    assert.equal(body.total, 3.02);
  }, seValores(1.005, 2.005));
});

test("valor não finito é tratado como ausente e não zera o mês", async () => {
  await comNotas(async ({ base }) => {
    const { body } = await json(`${base}/api/notas?competencia=2026-07`);

    assert.deepEqual(body.notas.map((n: any) => n.valor), [null, 10, -0.13]);
    assert.equal(body.total, 9.87);
  }, seValores(9e999, 10, -0.125));
});

test("valor que não dá para arredondar fica de fora e é avisado; resíduo de float vale zero", async () => {
  await comNotas(async ({ base }) => {
    const avisos = await comAvisos(async () => {
      const { status, body } = await json(`${base}/api/notas?competencia=2026-07`);

      assert.equal(status, 200);
      assert.deepEqual(body.notas.map((n: any) => n.valor), [null, 10, 0]);
      assert.equal(body.total, 10);
    });
    assert.deepEqual(avisos, ["[notas] valor da Venda inutilizável, nDPS 1"]);
  }, seValores(1e20, 10, 0.1 + 0.2 - 0.3));
});

test("trava curta de quem grava não derruba a leitura", async () => {
  await comNotas(async ({ base, dbPath }) => {
    initDb(":memory:");
    // Em outra thread: a espera do SQLite é síncrona e prenderia quem solta a trava.
    const escritor = new Worker(
      `const { parentPort, workerData } = require("node:worker_threads");
      const { DatabaseSync } = require("node:sqlite");
      const db = new DatabaseSync(workerData);
      db.exec("PRAGMA journal_mode=DELETE; BEGIN EXCLUSIVE");
      parentPort.postMessage("travado");
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 1500);
      db.exec("COMMIT");
      db.close();`,
      { eval: true, workerData: dbPath },
    );
    const fim = once(escritor, "exit");
    await once(escritor, "message");

    const { status, body } = await json(`${base}/api/notas?competencia=2026-08`);
    await fim;

    assert.equal(status, 200);
    assert.equal(body.total, 10);
  });
});

test("pasta no lugar do XML ou do PDF não conta como arquivo", async () => {
  await comNotas(async ({ base, outputDir }) => {
    await mkdir(join(outputDir, "autorizacao", `${CHAVE_C}.xml`));
    await mkdir(join(outputDir, `danfse-${CHAVE_C}.pdf`));

    const { body } = await json(`${base}/api/notas?competencia=2026-10`);

    assert.equal(body.notas[0].temXml, false);
    assert.equal(body.notas[0].temPdf, false);
    assert.equal(body.notas[0].valor, 300.05);
  });
});

test("sair do Fechamento invalida o pedido em andamento", () => {
  const html = readFileSync(new URL("./painel.html", import.meta.url), "utf8");
  assert.match(html, /if \(atual === 'fechamento'\) carregarFechamento\(\);\s*else pedidoFechamento\+\+;/);
  assert.match(html, /buscarJson\('\/api\/notas\/competencias'\);\s*if \(pedido !== pedidoFechamento\) return;/);
});

test("o Fechamento monta as linhas sem concatenar HTML", () => {
  const html = readFileSync(new URL("./painel.html", import.meta.url), "utf8");
  const script = html.slice(html.indexOf("// --- Fechamento"), html.indexOf("window.addEventListener('popstate'"));
  assert.match(script, /function linhaDaNota/);
  assert.doesNotMatch(script, /innerHTML|outerHTML|insertAdjacentHTML/);
});

test("competência fora do formato AAAA-MM responde 400", async () => {
  await comNotas(async ({ base }) => {
    const ruins = [
      "",
      "?competencia=",
      "?competencia=2026-9",
      "?competencia=2026-13",
      "?competencia=2026-00",
      "?competencia=2026-09-01",
      "?competencia=..%2F..",
      "?competencia=2026-09&competencia=2026-10",
    ];
    for (const query of ruins) {
      const { status, body } = await json(`${base}/api/notas${query}`);
      assert.equal(status, 400, query);
      assert.equal(body.erro, "Competência inválida: use AAAA-MM", query);
    }
    assert.deepEqual((await json(`${base}/api/notas?competencia=2020-01`)).body, {
      competencia: "2020-01",
      notas: [],
      total: 0,
      quantidade: 0,
      orfas: [],
      foraDoTotal: 0, xmlsNaoLidos: 0,
    });
  });
});

test("sem nenhuma Nota a lista de competências é vazia", async () => {
  await comNotas(
    async ({ base }) => {
      assert.deepEqual((await json(`${base}/api/notas/competencias`)).body, {
        competencias: [], foraDoTotal: 0, xmlsNaoLidos: 0, orfasIndisponiveis: "pasta autorizacao/ não existe",
      });
    },
    async () => {},
  );
});

test("as rotas de Notas não alteram o banco nem a pasta de saída", async () => {
  await comNotas(async ({ base, dbPath, outputDir }) => {
    const retrato = () => {
      const db = new DatabaseSync(dbPath, { readOnly: true });
      try {
        return {
          schema: db.prepare("SELECT name, sql FROM sqlite_master ORDER BY name").all(),
          vendas: db.prepare("SELECT * FROM vendas ORDER BY id").all(),
          notas: db.prepare("SELECT * FROM notas ORDER BY id").all(),
          tentativas: db.prepare("SELECT * FROM tentativas_emissao ORDER BY id").all(),
          arquivos: readdirSync(outputDir, { recursive: true }).sort(),
        };
      } finally {
        db.close();
      }
    };
    const antes = retrato();

    assert.equal((await json(`${base}/api/notas/competencias`)).status, 200);
    assert.equal((await json(`${base}/api/notas?competencia=2026-09`)).status, 200);
    assert.equal((await json(`${base}/api/notas?competencia=2026-10`)).status, 200);

    assert.deepEqual(retrato(), antes);
    assert.equal(existsSync(join(outputDir, "ndps.json")), false);
  });
});

test("sem outputDir injetado a pasta vem do NFSE_OUTPUT_DIR do .env, como no config", async () => {
  await comNotas(async ({ root, dbPath, outputDir }) => {
    const envPath = join(root, ".env");
    await writeFile(envPath, `NFSE_OUTPUT_DIR='${outputDir}'\n`);
    const anterior = process.env["NFSE_OUTPUT_DIR"];
    delete process.env["NFSE_OUTPUT_DIR"];
    const server = createServer(createPainelApp({ panelPort: 0, dbPath, envPath }));
    try {
      await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
      const { port } = server.address() as AddressInfo;
      const { body } = await json(`http://127.0.0.1:${port}/api/notas?competencia=2026-08`);
      assert.equal(body.total, 10);
      assert.equal(process.env["NFSE_OUTPUT_DIR"], undefined, "ler o .env não pode mudar o ambiente");
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()));
      if (anterior !== undefined) process.env["NFSE_OUTPUT_DIR"] = anterior;
    }
  });
});

// --- Notas órfãs: XML autorizado sem registro no banco ---

const CHAVE_ORFA = "6".repeat(50);
const CHAVE_OUTRA = "7".repeat(50);

const orfaDe = (chave: string, dCompet: string, extras: Partial<Xml> = {}): Xml => ({
  chave,
  nNFSe: "200",
  dCompet,
  xNome: "Tomador &amp; &#211;rf&#227;o",
  doc: "<CPF>11144477735</CPF>",
  vServ: "500.00",
  ...extras,
});

test("XML autorizado sem Nota no banco aparece como órfã e não é somado", async () => {
  await comNotas(async ({ base, outputDir }) => {
    await gravarXml(outputDir, orfaDe(CHAVE_ORFA, "2026-08-20"));

    const { body } = await json(`${base}/api/notas?competencia=2026-08`);

    assert.deepEqual(body.orfas, [{
      chave: CHAVE_ORFA,
      ndps: 42,
      nNFSe: "200",
      tomador: "Tomador & Órfão",
      valor: 500,
      homologacao: false,
      temXml: true,
      temPdf: false,
    }]);
    assert.equal(body.total, 10);
    assert.equal(body.quantidade, 1);
    assert.deepEqual(body.notas.map((n: any) => n.chave), [CHAVE_E]);
    const { competencias } = (await json(`${base}/api/notas/competencias`)).body;
    assert.deepEqual(
      competencias.map((c: any) => [c.competencia, c.total, c.quantidade, c.orfas]),
      [["2026-10", 300.05, 1, 0], ["2026-09", 3050.3, 3, 0], ["2026-08", 10, 1, 1]],
    );
  });
});

test("competência só com órfãs entra na lista com total e quantidade zero", async () => {
  await comNotas(async ({ base, outputDir }) => {
    await gravarXml(outputDir, orfaDe(CHAVE_ORFA, "2025-03-10", { nDPS: "20" }));
    await gravarXml(outputDir, orfaDe(CHAVE_OUTRA, "2025-03-11", { nDPS: "3" }));

    const { competencias } = (await json(`${base}/api/notas/competencias`)).body;
    assert.deepEqual(competencias.at(-1), { competencia: "2025-03", total: 0, quantidade: 0, estimada: false, orfas: 2 });

    const { body } = await json(`${base}/api/notas?competencia=2025-03`);
    assert.deepEqual(body.notas, []);
    assert.equal(body.total, 0);
    assert.equal(body.quantidade, 0);
    assert.deepEqual(body.orfas.map((o: any) => [o.chave, o.ndps]), [[CHAVE_OUTRA, 3], [CHAVE_ORFA, 20]]);
  });
});

test("órfã de homologação aparece marcada e não é somada", async () => {
  await comNotas(async ({ base, outputDir }) => {
    await gravarXml(outputDir, orfaDe(CHAVE_ORFA, "2026-08-20", { tpAmb: "2" }));

    const { body } = await json(`${base}/api/notas?competencia=2026-08`);

    assert.deepEqual(body.orfas.map((o: any) => [o.chave, o.homologacao]), [[CHAVE_ORFA, true]]);
    assert.equal(body.total, 10);
    assert.equal(body.quantidade, 1);
  });
});

// O painel cria o banco vazio ao subir: é o que sobra quando o original se perde.
test("banco perdido: todo XML autorizado vira órfã", async () => {
  await comNotas(
    async ({ base, dbPath }) => {
      assert.deepEqual((await json(`${base}/api/notas/competencias`)).body, {
        competencias: [{ competencia: "2026-08", total: 0, quantidade: 0, estimada: false, orfas: 1 }],
        foraDoTotal: 0,
        xmlsNaoLidos: 0,
      });
    },
    async (_dbPath, outputDir) => {
      await mkdir(join(outputDir, "autorizacao"));
      await gravarXml(outputDir, orfaDe(CHAVE_ORFA, "2026-08-20"));
    },
  );
});

test("nome fora de 50 dígitos, chave divergente, XML ilegível ou sem competência não são órfãs", async () => {
  await comNotas(async ({ base, outputDir }) => {
    const pasta = join(outputDir, "autorizacao");
    const curta = "8".repeat(49);
    const semCompetencia = "9".repeat(50);
    const ilegivel = "8".repeat(50);
    // Nome certo, chave de outra Nota por dentro.
    await writeFile(join(pasta, `${CHAVE_ORFA}.xml`), xmlAutorizado(orfaDe(CHAVE_OUTRA, "2026-08-20")));
    await writeFile(join(pasta, `${curta}.xml`), xmlAutorizado(orfaDe(CHAVE_OUTRA, "2026-08-20")));
    await writeFile(join(pasta, "copia 11144477735.xml"), xmlAutorizado(orfaDe(CHAVE_OUTRA, "2026-08-20")));
    await writeFile(join(pasta, "leia-me.txt"), "não é XML");
    await writeFile(join(pasta, `${ilegivel}.xml`), "<NFSe>quebrado");
    await gravarXml(outputDir, orfaDe(semCompetencia, "2026-13-01"));

    const avisos = await comAvisos(async () => {
      for (let vez = 0; vez < 2; vez++) {
        const { status, body } = await json(`${base}/api/notas?competencia=2026-08`);
        assert.equal(status, 200);
        assert.deepEqual(body.orfas, []);
        assert.equal(body.xmlsNaoLidos, 5);
      }
      assert.equal((await json(`${base}/api/notas/competencias`)).body.xmlsNaoLidos, 5);
    });

    for (const trecho of [CHAVE_ORFA, curta + ".xml", ilegivel, semCompetencia, "copia 111...35"]) {
      assert.equal(avisos.filter((aviso) => aviso.includes(trecho)).length, 1, trecho);
    }
    assert.ok(!avisos.some((aviso) => aviso.includes("11144477735") || aviso.includes("leia-me")));
  });
});

test("órfã que é link, ou em pasta autorizacao que aponta para fora, é recusada com aviso", async (t) => {
  await comNotas(async ({ base, root, outputDir }) => {
    const pasta = join(outputDir, "autorizacao");
    const fora = join(root, "fora");
    await mkdir(fora);
    await writeFile(join(fora, `${CHAVE_ORFA}.xml`), xmlAutorizado(orfaDe(CHAVE_ORFA, "2026-08-20")));
    const orfas = async () => (await json(`${base}/api/notas?competencia=2026-08`)).body.orfas;

    await rm(pasta, { recursive: true });
    await symlink(fora, pasta, "junction");
    await comAvisos(async () => {
      const { body } = await json(`${base}/api/notas?competencia=2026-08`);
      assert.deepEqual([body.orfas, body.xmlsNaoLidos, body.orfasIndisponiveis], [[], 0, "autorizacao/ é link"]);
    });

    await rm(pasta);
    await mkdir(pasta);
    try {
      await symlink(join(fora, `${CHAVE_ORFA}.xml`), join(pasta, `${CHAVE_ORFA}.xml`), "file");
    } catch (err: unknown) {
      if ((err as NodeJS.ErrnoException).code !== "EPERM") throw err;
      return t.skip("sem permissão para criar symlink de arquivo");
    }
    const avisos = await comAvisos(async () => {
      assert.deepEqual(await orfas(), []);
      assert.equal((await json(`${base}/api/notas?competencia=2026-08`)).body.xmlsNaoLidos, 1);
    });
    assert.equal(avisos.filter((aviso) => aviso.includes("órfã") && aviso.includes(CHAVE_ORFA)).length, 1);
  });
});

test("Nota sem nenhuma data válida conta em foraDoTotal, com ou sem XML recusado", async () => {
  await comNotas(
    async ({ base }) => {
      await comAvisos(async () => {
        assert.deepEqual((await json(`${base}/api/notas/competencias`)).body, { competencias: [], foraDoTotal: 2, xmlsNaoLidos: 0 });
        assert.equal((await json(`${base}/api/notas?competencia=2026-08`)).body.foraDoTotal, 2);
      });
    },
    async (dbPath, outputDir) => {
      initDb(dbPath);
      registrarNota({ chave_acesso: CHAVE_A, ndps: 1, emitida_em: "ontem" });
      registrarNota({ chave_acesso: CHAVE_B, ndps: 2, emitida_em: "" });
      await mkdir(join(outputDir, "autorizacao"));
      // XML sem competência utilizável: a Nota continua no banco, logo não é órfã.
      await gravarXml(outputDir, orfaDe(CHAVE_B, "2026-13-01"));
    },
  );
});

test("PDF em cache truncado aparece como indisponível, na Nota e na órfã", async () => {
  await comNotas(async ({ base, outputDir }) => {
    await gravarXml(outputDir, orfaDe(CHAVE_ORFA, "2026-08-20"));
    const gravarPdfs = async (conteudo: string) => {
      for (const chave of [CHAVE_E, CHAVE_ORFA]) await writeFile(join(outputDir, `danfse-${chave}.pdf`), conteudo);
    };
    const temPdf = async () => {
      const { body } = await json(`${base}/api/notas?competencia=2026-08`);
      return [body.notas[0].temPdf, body.orfas[0].temPdf];
    };
    // Maior que as pontas lidas.
    const corpo = "%PDF-1.4\n" + "x".repeat(5000);

    await comAvisos(async () => {
      for (const [conteudo, esperado] of [
        [corpo + "\n%%EOF\n", true],
        [corpo + "\n%%EOF\n" + " ".repeat(900), true],
        [corpo, false],
        // %%EOF só no começo não vale.
        ["%PDF %%EOF" + "x".repeat(5000), false],
        ["x".repeat(5000) + "\n%%EOF\n", false],
        ["%PDF %%EOF", true],
        ["%PD", false],
        ["", false],
      ] as Array<[string, boolean]>) {
        await gravarPdfs(conteudo);
        assert.deepEqual(await temPdf(), [esperado, esperado], conteudo.slice(0, 12) + " " + conteudo.length);
      }
    });
  });
});

test("o alerta das órfãs e o de fora do total concordam em número", () => {
  const html = readFileSync(new URL("./painel.html", import.meta.url), "utf8").replace(/\r\n/g, "\n");
  const fonte = /const contarNotas[\s\S]*?(?=\nasync function carregarFechamento)/.exec(html)?.[0];
  assert.ok(fonte, "textos do alerta não encontrados");
  const { tituloDasOrfas, alertaDoTotal } = new Function(fonte + "\nreturn { tituloDasOrfas, alertaDoTotal };")();

  assert.equal(tituloDasOrfas(1), "1 Nota autorizada fora do banco, não somada");
  assert.equal(tituloDasOrfas(2), "2 Notas autorizadas fora do banco, não somadas");
  assert.equal(alertaDoTotal([], 0), "");
  assert.equal(alertaDoTotal([], 1), "Atenção: 1 Nota fora do total: sem data válida.");
  assert.equal(
    alertaDoTotal([{ competenciaEstimada: false, valor: null }], 2),
    "Atenção: 1 Nota sem valor, fora do total; 2 Notas fora do total: sem data válida.",
  );
});

test("mês só de órfãs mais novo que os do banco vem primeiro na lista", async () => {
  await comNotas(async ({ base, outputDir }) => {
    await gravarXml(outputDir, orfaDe(CHAVE_ORFA, "2026-11-05"));

    const { competencias } = (await json(`${base}/api/notas/competencias`)).body;

    assert.deepEqual(competencias.map((c: any) => c.competencia), ["2026-11", "2026-10", "2026-09", "2026-08"]);
  });
});

test(".XML sem registro é órfã; com registro no banco não é órfã nem aviso", async () => {
  await comNotas(async ({ base, outputDir }) => {
    const pasta = join(outputDir, "autorizacao");
    await writeFile(join(pasta, `${CHAVE_ORFA}.XML`), xmlAutorizado(orfaDe(CHAVE_ORFA, "2026-08-20")));
    await writeFile(join(pasta, `${CHAVE_C}.XML`), xmlAutorizado(orfaDe(CHAVE_C, "2026-08-20")));

    const avisos = await comAvisos(async () => {
      const { body } = await json(`${base}/api/notas?competencia=2026-08`);
      assert.deepEqual(body.orfas.map((o: any) => [o.chave, o.temXml]), [[CHAVE_ORFA, true]]);
      assert.equal(body.xmlsNaoLidos, 0);
    });

    assert.deepEqual(avisos, []);
  });
});

test("PDF corrompido que não mudou é avisado uma vez só na listagem", async () => {
  await comNotas(async ({ base, outputDir }) => {
    await writeFile(join(outputDir, `danfse-${CHAVE_E}.pdf`), "%PDF pela metade, aviso unico");

    const avisos = await comAvisos(async () => {
      for (let vez = 0; vez < 3; vez++) await json(`${base}/api/notas?competencia=2026-08`);
    });

    assert.equal(avisos.filter((aviso) => aviso.includes("corrompido") && aviso.includes(CHAVE_E)).length, 1);
  });
});

test("autorizacao que não pode ser listada não derruba o Fechamento e é sinalizada", async () => {
  await comNotas(async ({ dbPath, outputDir }) => {
    // NUL no caminho: falha que não é "não existe" nem "não é pasta", em qualquer sistema.
    const ilegivel = outputDir + "\0";
    const motivo = "não foi possível listar autorizacao/ (ERR_INVALID_ARG_VALUE)";

    const avisos = await comAvisos(async () => {
      const mes = await notasDaCompetencia(dbPath, ilegivel, "2026-08");
      assert.equal(mes.orfasIndisponiveis, motivo);
      assert.equal(mes.total, 777.77);
      assert.equal((await listarCompetencias(dbPath, ilegivel)).orfasIndisponiveis, motivo);
    });

    assert.ok(avisos.some((aviso) => aviso.includes("órfãs não procuradas")));
  });
});

/** Nó de DOM mínimo: guarda filhos, classe e o clique. */
function no(texto = "", classe = ""): any {
  return {
    textContent: texto,
    className: classe,
    dataset: {} as Record<string, string>,
    filhos: [] as any[],
    hidden: false,
    disabled: false,
    focado: false,
    focus() { this.focado = true; },
    contains(outro: any) { return outro === this || this.todos().includes(outro); },
    append(...novos: any[]) { this.filhos.push(...novos); },
    replaceChildren(...novos: any[]) { this.filhos = novos; },
    todos(): any[] { return this.filhos.flatMap((f: any) => (typeof f === "string" ? [] : [f, ...f.todos()])); },
  };
}

function trecho(de: string, ate: string): string {
  const html = readFileSync(new URL("./painel.html", import.meta.url), "utf8").replace(/\r\n/g, "\n");
  const inicio = html.indexOf(de);
  const fim = html.indexOf(ate);
  assert.ok(inicio > 0 && fim > inicio, de);
  return html.slice(inicio, fim);
}

/** carregarFechamento e os itens de órfã da página, com DOM e respostas falsos. */
async function fechamentoNaTela(resumo: object, mes: object, elementos: Record<string, any> = {}, foco: any = null) {
  const el = (id: string) => (elementos[id] ??= no());
  const baixados: Array<[any, string]> = [];
  const avisos: string[] = [];
  const paraODas: unknown[][] = [];
  const carregar = new Function(
    "document", "buscarJson", "avisoFechamento", "elemento", "botao", "avisoDaLinha", "baixarArquivo", "brl",
    "Option", "history", "mostrarDas",
    "let pedidoFechamento = 0, competencias = [];\n" +
      "const soltarArquivos = () => {}, abrirDas = () => {}, linhaDaNota = () => [];\n" +
      "const competenciaDaUrl = () => '', urlDaCompetencia = () => '', rotuloDaCompetencia = () => '';\n" +
      "const vizinhas = () => ({});\n" +
      trecho("function arquivosDaNota", "function linhaDaNota") +
      trecho("const contarNotas", "// --- Conferência do DAS") +
      "return carregarFechamento;",
  )(
    { getElementById: el, createElement: () => no(), activeElement: foco },
    async (url: string) => (url.endsWith("competencias") ? resumo : mes),
    (texto: string) => { avisos.push(texto); },
    (_tag: string, texto: string, classe?: string) => no(texto, classe),
    (texto: string, aoClicar: () => void) => Object.assign(no(texto), { clicar: aoClicar }),
    (classe?: string) => no("", classe),
    (alvo: any, tipo: string) => { baixados.push([alvo, tipo]); },
    { format: (valor: number) => `R$ ${valor}` },
    function Option() { return no(); },
    { replaceState() {} },
    (...args: unknown[]) => { paraODas.push(args); },
  );
  await carregar();
  return { el, avisos, baixados, paraODas, carregar };
}

const MES_VAZIO = { notas: [], orfas: [], total: 0, quantidade: 0, foraDoTotal: 0, xmlsNaoLidos: 0 };
const ORFA_NA_TELA = {
  chave: CHAVE_ORFA, ndps: 7, nNFSe: "200", tomador: "Tomador", valor: 5, homologacao: false, temXml: true, temPdf: false,
};
const resumoDe = (foraDoTotal = 0) => ({ competencias: [{ competencia: "2026-08" }], foraDoTotal });

test("mês só de órfãs mostra o alerta, e o botão do item baixa a chave dele", async () => {
  const tela = await fechamentoNaTela(resumoDe(), { ...MES_VAZIO, orfas: [ORFA_NA_TELA] });

  assert.equal(tela.el("fech-alerta").hidden, false);
  assert.equal(tela.el("fech-conteudo").hidden, false);
  assert.equal(tela.el("fech-orfas").hidden, false);
  assert.equal(tela.el("fech-orfas-titulo").textContent, "1 Nota autorizada fora do banco, não somada");
  const [item, ...resto] = tela.el("fech-orfas-lista").filhos;
  assert.equal(resto.length, 0);
  item.todos().find((n: any) => n.textContent === "Baixar XML").clicar();
  const [[alvo, tipo]] = tela.baixados;
  assert.equal(tipo, "xml");
  assert.equal(alvo.dataset.chave, CHAVE_ORFA);
  // O download escreve o resultado dentro do próprio item.
  assert.deepEqual(
    alvo.todos().map((n: any) => n.className).filter((c: string) => c.startsWith("status-")),
    ["status-pdf", "status-xml"],
  );
});

test("sem órfã e sem aviso não há alerta; fora do total e busca falha aparecem", async () => {
  assert.equal((await fechamentoNaTela(resumoDe(), MES_VAZIO)).el("fech-alerta").hidden, true);

  // O número vem da mesma leitura que o total, não do resumo.
  const comFora = await fechamentoNaTela(resumoDe(9), { ...MES_VAZIO, foraDoTotal: 1 });
  assert.equal(comFora.el("fech-alerta").hidden, false);
  assert.equal(comFora.el("fech-orfas").hidden, true);
  assert.equal(comFora.el("fech-alerta-texto").textContent, "Atenção: 1 Nota fora do total: sem data válida.");

  const semBusca = await fechamentoNaTela(resumoDe(), {
    ...MES_VAZIO, orfasIndisponiveis: "pasta autorizacao/ não existe", xmlsNaoLidos: 2,
  });
  assert.equal(
    semBusca.el("fech-alerta-texto").textContent,
    "Busca de Notas fora do banco não rodou: pasta autorizacao/ não existe. 2 XML(s) em autorizacao/ não lido(s); veja o terminal.",
  );

  const semMes = await fechamentoNaTela({ competencias: [], foraDoTotal: 1 }, MES_VAZIO);
  assert.equal(semMes.avisos.at(-1), "Atenção: 1 Nota fora do total: sem data válida.");

  const novo = await fechamentoNaTela(
    { competencias: [], foraDoTotal: 0, xmlsNaoLidos: 0, orfasIndisponiveis: "pasta autorizacao/ não existe" },
    MES_VAZIO,
  );
  assert.equal(
    novo.avisos.at(-1),
    "Nenhuma Nota registrada ainda. Busca de Notas fora do banco não rodou: pasta autorizacao/ não existe.",
  );
});

test("rodapé aparece em mês só de órfãs, e o DAS recebe as órfãs e o fora do total", async () => {
  const comOrfa = await fechamentoNaTela(resumoDe(9), { ...MES_VAZIO, orfas: [ORFA_NA_TELA], foraDoTotal: 3 });
  assert.equal(comOrfa.el("fech-rodape").hidden, false);
  assert.deepEqual(comOrfa.paraODas, [[0, false, false, 0, [ORFA_NA_TELA], 3, undefined, 0]]);

  assert.equal((await fechamentoNaTela(resumoDe(), MES_VAZIO)).el("fech-rodape").hidden, true);
});

test("as órfãs além das 50 primeiras aparecem em levas pelo botão, com os mesmos downloads", async () => {
  const orfas = Array.from({ length: 120 }, (_, i) => ({ ...ORFA_NA_TELA, chave: String(i + 1).padStart(50, "0") }));
  const tela = await fechamentoNaTela(resumoDe(), { ...MES_VAZIO, orfas });
  const itens = () => tela.el("fech-orfas-lista").filhos;
  const mais = tela.el("fech-orfas-mais");
  const focados = () => itens().flatMap((item: any, i: number) => (item.focado ? [i] : []));

  // O DOM falso cria qualquer id: o botão precisa existir na marcação.
  assert.match(readFileSync(new URL("./painel.html", import.meta.url), "utf8"), /<button type="button" id="fech-orfas-mais" hidden><\/button>/);

  assert.equal(tela.el("fech-orfas-titulo").textContent, "120 Notas autorizadas fora do banco, não somadas");
  assert.deepEqual([itens().length, mais.hidden, mais.textContent], [50, false, "Mostrar mais 50"]);
  assert.deepEqual(focados(), []);

  mais.onclick();
  assert.deepEqual([itens().length, mais.hidden, mais.textContent], [100, false, "Mostrar mais 20"]);
  assert.deepEqual(focados(), [50]);
  assert.equal(itens()[50].tabIndex, -1);

  mais.onclick();
  assert.deepEqual([itens().length, mais.hidden], [120, true]);
  assert.deepEqual(focados(), [50, 100]);
  itens()[119].todos().find((n: any) => n.textContent === "Baixar PDF").clicar();
  const [[alvo, tipo]] = tela.baixados;
  assert.deepEqual([tipo, alvo.dataset.chave], ["pdf", "00000000000000000000000000000000000000000000000120"]);

  // Trocar de mês recarrega: volta às 50 primeiras.
  await tela.carregar();
  assert.deepEqual([itens().length, mais.hidden, mais.textContent], [50, false, "Mostrar mais 50"]);
});

test("com 52 órfãs o botão oferece as 2 que faltam; até 50 não há botão", async () => {
  const orfas = Array.from({ length: 52 }, () => ORFA_NA_TELA);
  const tela = await fechamentoNaTela(resumoDe(), { ...MES_VAZIO, orfas });
  assert.equal(tela.el("fech-orfas-lista").filhos.length, 50);
  assert.equal(tela.el("fech-orfas-mais").textContent, "Mostrar mais 2");

  const justas = await fechamentoNaTela(resumoDe(), { ...MES_VAZIO, orfas: orfas.slice(0, 50) });
  assert.equal(justas.el("fech-orfas-mais").hidden, true);
});

test("arquivo no lugar da pasta autorizacao é dito na resposta, não vira lista vazia calada", async () => {
  await comNotas(async ({ base, outputDir }) => {
    const pasta = join(outputDir, "autorizacao");
    await rm(pasta, { recursive: true });
    await writeFile(pasta, "arquivo no lugar da pasta");

    await comAvisos(async () => {
      for (const rota of ["/api/notas/competencias", "/api/notas?competencia=2026-08"]) {
        const { status, body } = await json(`${base}${rota}`);
        assert.equal(status, 200, rota);
        assert.equal(body.orfasIndisponiveis, "autorizacao não é uma pasta", rota);
      }
    });
  });
});

test("XML com menos de 60 s não é órfã nem não lido: pode ser emissão em andamento", async () => {
  await comNotas(
    async ({ base, outputDir }) => {
      const pasta = join(outputDir, "autorizacao");
      await gravarXml(outputDir, orfaDe(CHAVE_ORFA, "2026-08-20"));
      await writeFile(join(pasta, `${CHAVE_OUTRA}.xml`), "<NFSe>pela metade");
      const ler = async () => {
        const { body } = await json(`${base}/api/notas?competencia=2026-08`);
        return [body.orfas.length, body.xmlsNaoLidos];
      };

      await comAvisos(async () => {
        assert.deepEqual(await ler(), [0, 0]);
        const antes = new Date(Date.now() - 61_000);
        for (const chave of [CHAVE_ORFA, CHAVE_OUTRA]) await utimes(join(pasta, `${chave}.xml`), antes, antes);
        assert.deepEqual(await ler(), [1, 1]);
      });
    },
    semear,
    null,
  );
});

test("nDPS além do inteiro seguro vira null em vez de um número errado", async () => {
  await comNotas(async ({ base, outputDir }) => {
    await gravarXml(outputDir, orfaDe(CHAVE_ORFA, "2026-08-20", { nDPS: "9007199254740993" }));

    const { body } = await json(`${base}/api/notas?competencia=2026-08`);

    assert.equal(body.orfas[0].ndps, null);
  });
});

test("arquivo recusado é avisado uma vez por versão, não a cada consulta", async () => {
  await comNotas(async ({ base, outputDir }) => {
    const pasta = join(outputDir, "autorizacao");
    // Pasta no lugar do arquivo é recusa que não depende de permissão para criar link.
    for (const chave of [CHAVE_C, CHAVE_ORFA]) await mkdir(join(pasta, `${chave}.xml`));
    await mkdir(join(outputDir, `danfse-${CHAVE_E}.pdf`));

    const avisos = await comAvisos(async () => {
      for (let vez = 0; vez < 2; vez++) {
        await json(`${base}/api/notas?competencia=2026-08`);
        await json(`${base}/api/notas/competencias`);
      }
    });

    assert.equal(avisos.length, 3);
    for (const chave of [CHAVE_C, CHAVE_ORFA, CHAVE_E]) {
      assert.equal(avisos.filter((aviso) => aviso.includes(chave)).length, 1, chave);
    }
  });
});

test("a lista de competências não abre os PDFs", async () => {
  await comNotas(async ({ base, outputDir }) => {
    await writeFile(join(outputDir, `danfse-${CHAVE_E}.pdf`), "%PDF cortado");

    const avisos = await comAvisos(async () => { await json(`${base}/api/notas/competencias`); });

    assert.deepEqual(avisos, []);
  });
});

test("arquivo que some da pasta é esquecido: se voltar, é avisado de novo", async () => {
  await comNotas(async ({ base, outputDir }) => {
    const nomeRuim = join(outputDir, "autorizacao", "copia-sintetica.xml");
    const xmlRuim = join(outputDir, "autorizacao", `${CHAVE_OUTRA}.xml`);
    const data = new Date("2030-01-01T00:00:00Z");
    const gravar = async () => {
      for (const caminho of [nomeRuim, xmlRuim]) {
        await writeFile(caminho, "<NFSe>quebrado");
        await utimes(caminho, data, data);
      }
    };
    const ler = () => json(`${base}/api/notas?competencia=2026-08`);

    const avisos = await comAvisos(async () => {
      await gravar();
      await ler();
      await rm(nomeRuim);
      await rm(xmlRuim);
      await ler();
      await gravar();
      await ler();
    });

    assert.equal(avisos.filter((aviso) => aviso.includes("copia-sintetica")).length, 2);
    assert.equal(avisos.filter((aviso) => aviso.includes(CHAVE_OUTRA)).length, 2);
  });
});

test("órfã sem permissão de leitura conta como não lida", async (t) => {
  // chmod não tira a leitura no Windows nem do root.
  if (process.platform === "win32" || process.getuid?.() === 0) return t.skip("não há como forçar EACCES aqui");
  await comNotas(async ({ base, outputDir }) => {
    const caminho = join(outputDir, "autorizacao", `${CHAVE_ORFA}.xml`);
    await gravarXml(outputDir, orfaDe(CHAVE_ORFA, "2026-08-20"));
    await chmod(caminho, 0o000);

    await comAvisos(async () => {
      const { status, body } = await json(`${base}/api/notas?competencia=2026-08`);
      assert.equal(status, 200);
      assert.deepEqual(body.orfas, []);
      assert.equal(body.xmlsNaoLidos, 1);
    });
  });
});

test("o corte em 50 não esconde a órfã de produção atrás das de homologação", async () => {
  const homologacao = Array.from({ length: 50 }, () => ({ ...ORFA_NA_TELA, homologacao: true }));
  const producao = { ...ORFA_NA_TELA, chave: CHAVE_OUTRA };
  const tela = await fechamentoNaTela(resumoDe(), { ...MES_VAZIO, orfas: [...homologacao, producao] });

  const [primeiro] = tela.el("fech-orfas-lista").filhos;
  assert.ok(primeiro.todos().some((n: any) => n.textContent === "Chave " + CHAVE_OUTRA));
});

test("PDF corrompido que some e volta é avisado de novo", async () => {
  await comNotas(async ({ base, outputDir }) => {
    const caminho = join(outputDir, `danfse-${CHAVE_E}.pdf`);
    const data = new Date("2030-01-01T00:00:00Z");
    const gravar = async () => {
      await writeFile(caminho, "%PDF cortado e esquecido");
      await utimes(caminho, data, data);
    };
    const ler = () => json(`${base}/api/notas?competencia=2026-08`);

    const avisos = await comAvisos(async () => {
      await gravar();
      await ler();
      await rm(caminho);
      await ler();
      await gravar();
      await ler();
    });

    assert.equal(avisos.filter((aviso) => aviso.includes("corrompido")).length, 2);
  });
});

test("autorizacao que é junction para outra pasta da saída não é varrida", async (t) => {
  await comNotas(async ({ base, outputDir }) => {
    const pasta = join(outputDir, "autorizacao");
    const backup = join(outputDir, "backup");
    await rm(pasta, { recursive: true });
    await mkdir(backup);
    await writeFile(join(backup, `${CHAVE_ORFA}.xml`), xmlAutorizado(orfaDe(CHAVE_ORFA, "2026-08-20")));
    await writeFile(join(backup, "copia 11144477735.xml"), "<NFSe/>");
    try {
      await symlink(backup, pasta, "junction");
    } catch (err: unknown) {
      if ((err as NodeJS.ErrnoException).code !== "EPERM") throw err;
      return t.skip("sem permissão para criar junction");
    }

    const avisos = await comAvisos(async () => {
      const { body } = await json(`${base}/api/notas?competencia=2026-08`);
      assert.deepEqual(body.orfas, []);
      assert.equal(body.xmlsNaoLidos, 0);
      assert.equal(body.orfasIndisponiveis, "autorizacao/ é link");
      const lista = (await json(`${base}/api/notas/competencias`)).body;
      assert.equal(lista.orfasIndisponiveis, "autorizacao/ é link");
    });

    assert.ok(!avisos.some((aviso) => aviso.includes("copia") || aviso.includes(CHAVE_ORFA)));
  });
});

/**
 * Notas com a chave do banco fora do padrão. registrarNota recusa essas formas (só um banco
 * mexido à mão as tem), então entram com uma chave válida e são trocadas por SQL.
 */
function comChavesTortas(dbPath: string, linhas: Array<[bruta: string, emitidaEm: string, valor: number]>): void {
  initDb(dbPath);
  linhas.forEach(([, emitidaEm, valor], i) => {
    nota(`venda-torta-${i}`, String(i + 1).repeat(50), i + 1, emitidaEm, valor, "Venda", "52998224725");
  });
  const db = new DatabaseSync(dbPath);
  const trocar = db.prepare("UPDATE notas SET chave_acesso = ? WHERE chave_acesso = ?");
  linhas.forEach(([bruta], i) => trocar.run(bruta, String(i + 1).repeat(50)));
  db.close();
}

const SEIS = "66666666666666666666666666666666666666666666666666";
const SETE = "77777777777777777777777777777777777777777777777777";

test("chave com prefixo NFS no banco: a Nota vai para o mês do XML, uma vez só, e não é órfã", async () => {
  await comNotas(
    async ({ base, outputDir }) => {
      await writeFile(join(outputDir, `danfse-${SEIS}.pdf`), "%PDF sintetico %%EOF");

      const avisos = await comAvisos(async () => {
        for (let vez = 0; vez < 2; vez++) {
          const agosto = (await json(`${base}/api/notas?competencia=2026-08`)).body;
          assert.deepEqual(
            agosto.notas.map((n: any) => [n.chave, n.competenciaEstimada, n.valor, n.temXml, n.temPdf]),
            [[SEIS, false, 500, true, true]],
          );
          assert.deepEqual(agosto.orfas, []);
          assert.equal(agosto.total, 500);
        }
        assert.deepEqual((await json(`${base}/api/notas/competencias`)).body.competencias, [
          { competencia: "2026-08", total: 500, quantidade: 1, estimada: false, orfas: 0 },
        ]);
        // O botão da linha usa a chave mostrada.
        assert.equal((await fetch(`${base}/api/notas/${SEIS}/xml`)).status, 200);
      });

      assert.deepEqual(avisos, [
        `[notas] chave fora do padrão no banco; usada a forma de 50 dígitos, chave ${SEIS}`,
      ]);
    },
    async (dbPath, outputDir) => {
      comChavesTortas(dbPath, [[`NFS${SEIS}`, "2026-09-01T15:00:00.000Z", 20]]);
      await mkdir(join(outputDir, "autorizacao"));
      await gravarXml(outputDir, orfaDe(SEIS, "2026-08-20"));
    },
  );
});

test("XML de homologação atrás de chave com espaços leva o selo e não é somado", async () => {
  await comNotas(
    async ({ base }) => {
      await comAvisos(async () => {
        const { body } = await json(`${base}/api/notas?competencia=2026-08`);

        assert.deepEqual(body.notas.map((n: any) => [n.chave, n.homologacao, n.valor]), [[SETE, true, 500]]);
        assert.deepEqual(body.orfas, []);
        assert.equal(body.total, 0);
        assert.equal(body.quantidade, 0);
      });
    },
    async (dbPath, outputDir) => {
      comChavesTortas(dbPath, [[` ${SETE} `, "2026-08-02T15:00:00.000Z", 20]]);
      await mkdir(join(outputDir, "autorizacao"));
      await gravarXml(outputDir, orfaDe(SETE, "2026-08-20", { tpAmb: "2" }));
    },
  );
});

test("chave que não chega a 50 dígitos fica como está no banco, com os dados dele", async () => {
  const curtaComEspacos = ` ${"6".repeat(49)} `;
  const curtaComPrefixo = `NFS${"7".repeat(49)}`;
  await comNotas(
    async ({ base }) => {
      const avisos = await comAvisos(async () => {
        const { body } = await json(`${base}/api/notas?competencia=2026-08`);

        assert.deepEqual(
          body.notas.map((n: any) => [n.chave, n.competenciaEstimada, n.temXml, n.valor]),
          [
            [" 6666666666666666666666666666666666666666666666666 ", true, false, 10],
            ["NFS7777777777777777777777777777777777777777777777777", true, false, 20],
          ],
        );
        assert.equal(body.total, 30);
      });
      assert.ok(!avisos.some((aviso) => aviso.includes("fora do padrão")));
    },
    async (dbPath) => {
      comChavesTortas(dbPath, [
        [curtaComEspacos, "2026-08-01T15:00:00.000Z", 10],
        [curtaComPrefixo, "2026-08-02T15:00:00.000Z", 20],
      ]);
    },
  );
});

test("duas linhas para a mesma chave: o XML é somado uma vez, e a outra fica com os dados do banco", async () => {
  // Com a linha de chave exata, ela é a dona do XML; só com linhas tortas, a primeira.
  for (const [dona, outra] of [[SEIS, ` ${SEIS} `], [`NFS${SEIS}`, ` ${SEIS} `]]) {
    await comNotas(
      async ({ base }) => {
        const avisos = await comAvisos(async () => {
          for (let vez = 0; vez < 2; vez++) {
            const agosto = (await json(`${base}/api/notas?competencia=2026-08`)).body;
            assert.deepEqual(agosto.notas.map((n: any) => [n.chave, n.valor]), [[SEIS, 500]]);
            assert.equal(agosto.total, 500);
            assert.deepEqual(agosto.orfas, []);
          }
          const setembro = (await json(`${base}/api/notas?competencia=2026-09`)).body;
          assert.deepEqual(
            setembro.notas.map((n: any) => [n.chave, n.valor, n.competenciaEstimada, n.temXml]),
            [[outra, 30, true, false]],
          );
        });
        // O aviso é um por processo: a segunda volta do laço não o repete.
        assert.ok(avisos.filter((aviso) => aviso.includes("repetida")).length <= 1);
        if (dona === SEIS) {
          assert.deepEqual(avisos.filter((aviso) => aviso.includes("repetida")), [
            `[notas] chave repetida no banco; linha fora do padrão mantida com os dados do banco, chave ${SEIS}`,
          ]);
        }
      },
      async (dbPath, outputDir) => {
        comChavesTortas(dbPath, [
          [dona, "2026-08-02T15:00:00.000Z", 20],
          [outra, "2026-09-02T15:00:00.000Z", 30],
        ]);
        await mkdir(join(outputDir, "autorizacao"));
        await gravarXml(outputDir, orfaDe(SEIS, "2026-08-20"));
      },
    );
  }
});

test("o mês só confere os PDFs dele, e trocar de mês não repete o aviso", async () => {
  await comNotas(async ({ base, outputDir }) => {
    await writeFile(join(outputDir, `danfse-${CHAVE_E}.pdf`), "%PDF cortado em agosto");
    const ler = (mes: string) => json(`${base}/api/notas?competencia=${mes}`);

    const outroMes = await comAvisos(async () => { await ler("2026-09"); });
    assert.deepEqual(outroMes, []);

    const avisos = await comAvisos(async () => {
      await ler("2026-08");
      await ler("2026-09");
      await ler("2026-08");
    });
    assert.equal(avisos.filter((aviso) => aviso.includes(CHAVE_E)).length, 1);
  });
});

/** Arquivo aberto falso: tamanho informado e quantos bytes cada leitura consegue entregar. */
function aberto(conteudo: Buffer, tamanhoInformado = conteudo.length) {
  return {
    stat: async () => ({ size: tamanhoInformado, mtimeMs: 5 }),
    read: async (destino: Buffer, inicio: number, tamanho: number, posicao: number) => ({
      bytesRead: posicao < conteudo.length ? conteudo.copy(destino, inicio, posicao, posicao + tamanho) : 0,
    }),
  } as any;
}

test("as pontas do PDF usam o tamanho do arquivo aberto; leitura curta não vale", async () => {
  const pdf = Buffer.from("%PDF-1.4\n" + "x".repeat(3000) + "\n%%EOF\n");

  const inteiro = await lerPontas(aberto(pdf));
  assert.equal(inteiro.versao, `5:${pdf.length}`);
  assert.equal(inteiro.pontas?.subarray(0, 4).toString(), "%PDF");
  assert.equal(inteiro.pontas?.subarray(-7).toString(), "\n%%EOF\n");

  // O arquivo encolheu entre o stat e a leitura.
  assert.equal((await lerPontas(aberto(pdf.subarray(0, 2000), pdf.length))).pontas, null);
  assert.equal((await lerPontas(aberto(pdf.subarray(0, 3), pdf.length))).pontas, null);
});

test("PDF corrompido com outra caixa no nome também é avisado uma vez só", async (t) => {
  if (process.platform !== "win32") return t.skip("só o Windows acha o arquivo com outra caixa");
  await comNotas(async ({ base, outputDir }) => {
    await writeFile(join(outputDir, `DANFSe-${CHAVE_E}.PDF`), "%PDF cortado, outra caixa");

    const avisos = await comAvisos(async () => {
      for (let vez = 0; vez < 3; vez++) await json(`${base}/api/notas?competencia=2026-08`);
    });

    assert.equal(avisos.filter((aviso) => aviso.includes(CHAVE_E)).length, 1);
  });
});

test("troca de mês: foco que sumiria ou ficaria desabilitado vai para o seletor, ou para o título", async () => {
  // Foco numa linha do livro-razão, que é recriada.
  const linha = no();
  const naLinha = await fechamentoNaTela(resumoDe(), MES_VAZIO, { "fech-conteudo": Object.assign(no(), { filhos: [linha] }) }, linha);
  assert.equal(naLinha.el("fech-competencia").focado, true);

  // Como na página: o botão fica vários níveis abaixo de fech-conteudo.
  const fundo = no();
  const conteudo = no();
  let pai = conteudo;
  for (const filho of [no(), no(), no(), fundo]) {
    pai.append(filho);
    pai = filho;
  }
  const noFundo = await fechamentoNaTela(resumoDe(), MES_VAZIO, { "fech-conteudo": conteudo }, fundo);
  assert.equal(noFundo.el("fech-competencia").focado, true);

  // Botão anterior no mês mais antigo (vizinhas falso não devolve vizinho).
  for (const id of ["fech-anterior", "fech-proxima"]) {
    const botao = no();
    const noExtremo = await fechamentoNaTela(resumoDe(), MES_VAZIO, { [id]: botao }, botao);
    assert.equal(noExtremo.el("fech-competencia").focado, true, id);
  }

  // Sem mês nenhum o seletor some: o foco vai para o título.
  const seletor = no();
  const semMes = await fechamentoNaTela(
    { competencias: [], foraDoTotal: 0 }, MES_VAZIO, { "fech-mes": Object.assign(no(), { filhos: [seletor] }) }, seletor,
  );
  assert.equal(semMes.el("fech-titulo").focado, true);

  // Foco fora do Fechamento fica onde está.
  const fora = await fechamentoNaTela(resumoDe(), MES_VAZIO, {}, no());
  assert.equal(fora.el("fech-competencia").focado, false);
});

test("os botões repetidos de XML e PDF têm nome que distingue a Nota", async () => {
  const semNumero = { ...ORFA_NA_TELA, nNFSe: null, chave: CHAVE_OUTRA };
  const tela = await fechamentoNaTela(resumoDe(), { ...MES_VAZIO, orfas: [ORFA_NA_TELA, semNumero] });
  const nomes = tela.el("fech-orfas-lista").filhos.flatMap((item: any) =>
    item.todos().map((n: any) => n.ariaLabel).filter(Boolean));
  assert.deepEqual(nomes, [
    "Baixar XML da Nota 200, chave final 666666",
    "Baixar PDF da Nota 200, chave final 666666",
    "Baixar XML da Nota sem número, chave final 777777",
    "Baixar PDF da Nota sem número, chave final 777777",
  ]);
});

test("no livro-razão, copiar chave, XML e PDF dizem de qual Nota são", () => {
  const criar = (): any => Object.assign(no(), {
    setAttribute() {}, addEventListener() {}, prepend(...novos: any[]) { this.filhos.unshift(...novos); },
  });
  const linhaDaNota = new Function(
    "document", "brl",
    trecho("function rotuloDaCompetencia", "const contarNotas") + "return linhaDaNota;",
  )({ createElement: criar }, { format: (valor: number) => `R$ ${valor}` });

  const [, detalhe] = linhaDaNota({
    chave: CHAVE_A, ndps: 11, nNFSe: "101", competencia: "2026-09", emitidaEm: "2026-09-30", temXml: true, temPdf: false,
  }, 0);

  assert.deepEqual(detalhe.todos().map((n: any) => n.ariaLabel).filter(Boolean), [
    "Copiar chave da Nota 101, chave final 111111",
    "Baixar XML da Nota 101, chave final 111111",
    "Baixar PDF da Nota 101, chave final 111111",
  ]);
  // O que o download cria depois usa o mesmo complemento de nome.
  assert.equal(detalhe.dataset.deQual, " da Nota 101, chave final 111111");
});
