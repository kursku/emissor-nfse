/**
 * Arquivos da Nota (XML e PDF) por HTTP, sobre uma pasta de saída temporária.
 * O gerador de PDF é falso: nenhum teste precisa de navegador. Dados falsos.
 */
import { lstatSync, readFileSync, readdirSync } from "node:fs";
import { mkdir, mkdtemp, rm, symlink, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import assert from "node:assert/strict";

import { DanfseBrowserUnavailableError } from "../danfse.js";
import { PRAZO_GERACAO_PDF_MS, gravarPdfEmCache } from "../notas-locais.js";
import { initDb, registrarNota, upsertVenda } from "../store.js";
import { createPainelApp } from "./server.js";

const MODELO = readFileSync(new URL("../fixtures/danfse-sintetica.xml", import.meta.url), "utf8");
const CHAVE_A = "1".repeat(50);
const CHAVE_C = "3".repeat(50);
const CHAVE_D = "4".repeat(50);
const XML_A = MODELO.replace(`Id="NFS${"9".repeat(50)}"`, `Id="NFS${CHAVE_A}"`);
const PDF_FALSO = "%PDF-1.4 sintetico\n%%EOF\n";

interface Ambiente {
  base: string;
  root: string;
  dbPath: string;
  outputDir: string;
  chamadas: string[];
}

const geraPdfFalso = async () => Buffer.from(PDF_FALSO);

/** Só a Nota A tem XML. */
async function comPainel(
  usar: (ambiente: Ambiente) => Promise<void>,
  gerar: (xml: string) => Promise<Buffer> = geraPdfFalso,
  prazoPdfMs?: number,
): Promise<void> {
  const root = await mkdtemp(join(tmpdir(), "nfse-arquivos-"));
  const dbPath = join(root, "emissor.db");
  const outputDir = join(root, "saida");
  await mkdir(join(outputDir, "autorizacao"), { recursive: true });
  await writeFile(join(outputDir, "autorizacao", `${CHAVE_A}.xml`), XML_A);
  initDb(dbPath);
  upsertVenda({ id_venda: "venda-a", valor: 10, status: "emitida" });
  registrarNota({ chave_acesso: CHAVE_A, ndps: 1, id_venda: "venda-a", emitida_em: "2026-09-15T15:00:00.000Z" });
  const chamadas: string[] = [];
  const server = createServer(createPainelApp({
    panelPort: 0,
    dbPath,
    outputDir,
    prazoPdfMs,
    gerarDanfsePdf: (xml) => {
      chamadas.push(xml);
      return gerar(xml);
    },
  }));
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const originalError = console.error;
  console.error = () => {};
  try {
    const { port } = server.address() as AddressInfo;
    await usar({ base: `http://127.0.0.1:${port}`, root, dbPath, outputDir, chamadas });
  } finally {
    console.error = originalError;
    await new Promise<void>((resolve) => server.close(() => resolve()));
    initDb(":memory:");
    await rm(root, { recursive: true, force: true });
  }
}

async function arquivo(url: string) {
  const response = await fetch(url);
  return {
    status: response.status,
    tipo: response.headers.get("content-type"),
    disposicao: response.headers.get("content-disposition"),
    texto: await response.text(),
  };
}

async function recusa(url: string): Promise<[number, unknown]> {
  const response = await fetch(url);
  return [response.status, await response.json()];
}

const daRaiz = (outputDir: string) => readdirSync(outputDir).sort();

test("a rota XML devolve os bytes do XML autorizado, como anexo com nome só de dígitos", async () => {
  await comPainel(async ({ base, outputDir }) => {
    const bytes = "<NFSe>sintético &amp; literal</NFSe>\n";
    await writeFile(join(outputDir, "autorizacao", `${CHAVE_C}.xml`), bytes);

    const resposta = await arquivo(`${base}/api/notas/${CHAVE_C}/xml`);

    assert.equal(resposta.status, 200);
    assert.equal(resposta.tipo, "application/xml");
    assert.equal(resposta.disposicao, `attachment; filename="${"3".repeat(50)}.xml"`);
    assert.equal(resposta.texto, bytes);
  });
});

test("PDF em cache é servido sem gerar", async () => {
  await comPainel(async ({ base, outputDir, chamadas }) => {
    await writeFile(join(outputDir, `danfse-${CHAVE_C}.pdf`), "%PDF do cache %%EOF");

    const resposta = await arquivo(`${base}/api/notas/${CHAVE_C}/pdf`);

    assert.equal(resposta.status, 200);
    assert.equal(resposta.tipo, "application/pdf");
    assert.equal(resposta.disposicao, `inline; filename="${"3".repeat(50)}.pdf"`);
    assert.equal(resposta.texto, "%PDF do cache %%EOF");
    assert.equal(chamadas.length, 0);
  });
});

test("sem cache, o PDF é gerado do XML uma vez e guardado como danfse-<chave>.pdf", async () => {
  await comPainel(async ({ base, outputDir, chamadas }) => {
    const primeira = await arquivo(`${base}/api/notas/${CHAVE_A}/pdf`);
    const segunda = await arquivo(`${base}/api/notas/${CHAVE_A}/pdf`);

    assert.equal(primeira.status, 200);
    assert.equal(primeira.tipo, "application/pdf");
    assert.equal(primeira.texto, PDF_FALSO);
    assert.equal(segunda.texto, PDF_FALSO);
    assert.deepEqual(chamadas, [XML_A]);
    assert.deepEqual(daRaiz(outputDir), ["autorizacao", `danfse-${"1".repeat(50)}.pdf`]);
  });
});

test("dois pedidos simultâneos do mesmo PDF fazem uma geração só", async () => {
  let liberar!: () => void;
  const espera = new Promise<void>((resolve) => { liberar = resolve; });
  await comPainel(
    async ({ base, chamadas }) => {
      const url = `${base}/api/notas/${CHAVE_A}/pdf`;
      const pedidos = [arquivo(url), arquivo(url)];
      // Os dois precisam estar no servidor antes de a geração terminar.
      await new Promise((resolve) => setTimeout(resolve, 200));
      liberar();
      const respostas = await Promise.all(pedidos);

      assert.deepEqual(respostas.map((r) => [r.status, r.texto]), [[200, PDF_FALSO], [200, PDF_FALSO]]);
      assert.equal(chamadas.length, 1);
    },
    async () => {
      await espera;
      return Buffer.from(PDF_FALSO);
    },
  );
});

test("geração que falha responde com o motivo, não deixa arquivo e pode ser tentada de novo", async () => {
  const geracoes: Array<() => Promise<Buffer>> = [
    async () => { throw new DanfseBrowserUnavailableError("sem browser", "none"); },
    async () => { throw new DanfseBrowserUnavailableError("sem browser", "configured"); },
    async () => { throw new Error("browser morreu"); },
    // PDF truncado não pode entrar no cache.
    async () => Buffer.from("%PDF pela metade"),
    geraPdfFalso,
  ];
  await comPainel(
    async ({ base, outputDir }) => {
      const url = `${base}/api/notas/${CHAVE_A}/pdf`;
      const esperado: Array<[number, string]> = [
        [503, "navegador não encontrado; baixe o XML"],
        [503, "navegador de NFSE_DANFSE_BROWSER não encontrado; baixe o XML"],
        [500, "falha ao gerar o PDF; baixe o XML"],
        [500, "falha ao gerar o PDF; baixe o XML"],
      ];
      for (const [status, erro] of esperado) {
        assert.deepEqual(await recusa(url), [status, { erro }]);
        assert.deepEqual(daRaiz(outputDir), ["autorizacao"]);
      }
      assert.equal((await arquivo(url)).status, 200);
    },
    () => geracoes.shift()!(),
  );
});

test("XML ilegível ou de outra chave não vira PDF", async () => {
  await comPainel(async ({ base, outputDir, chamadas }) => {
    await writeFile(join(outputDir, "autorizacao", `${CHAVE_C}.xml`), "<nada/>");
    // XML da Nota A gravado com o nome da chave D.
    await writeFile(join(outputDir, "autorizacao", `${CHAVE_D}.xml`), XML_A);

    for (const chave of [CHAVE_C, CHAVE_D]) {
      assert.deepEqual(
        await recusa(`${base}/api/notas/${chave}/pdf`),
        [422, { erro: "XML inválido para gerar o PDF; baixe o XML" }],
      );
    }
    assert.equal(chamadas.length, 0);
    assert.deepEqual(daRaiz(outputDir), ["autorizacao"]);
  });
});

test("chave que não tem exatamente 50 dígitos responde 400", async () => {
  await comPainel(async ({ base, root }) => {
    await writeFile(join(root, "segredo.xml"), "<segredo/>");
    const ruins = [
      "1".repeat(49),
      "1".repeat(51),
      "a".repeat(50),
      `${"1".repeat(50)}%0A`,
      "..%2F..%2Fsegredo",
      "..%5C..%5Csegredo",
    ];
    for (const ruim of ruins) {
      for (const tipo of ["xml", "pdf"]) {
        assert.deepEqual(
          await recusa(`${base}/api/notas/${ruim}/${tipo}`),
          [400, { erro: "Chave de acesso inválida: use 50 dígitos" }],
          `${ruim}/${tipo}`,
        );
      }
    }
    // Pontos codificados somem na normalização da URL: não chegam a rota nenhuma.
    assert.equal((await fetch(`${base}/api/notas/%2E%2E/xml`)).status, 404);
  });
});

test("arquivo ausente responde 404 com o motivo", async () => {
  await comPainel(async ({ base, outputDir, chamadas }) => {
    assert.deepEqual(
      await recusa(`${base}/api/notas/${CHAVE_C}/xml`),
      [404, { erro: "XML autorizado não encontrado na pasta de saída" }],
    );
    assert.deepEqual(
      await recusa(`${base}/api/notas/${CHAVE_C}/pdf`),
      [404, { erro: "sem PDF em cache e sem XML para gerar" }],
    );
    assert.equal(chamadas.length, 0);
    assert.deepEqual(daRaiz(outputDir), ["autorizacao"]);
  });
});

test("pasta no lugar do arquivo não é servida nem sobrescrita", async () => {
  await comPainel(async ({ base, outputDir, chamadas }) => {
    await mkdir(join(outputDir, "autorizacao", `${CHAVE_C}.xml`));
    await mkdir(join(outputDir, `danfse-${CHAVE_A}.pdf`));

    assert.equal((await recusa(`${base}/api/notas/${CHAVE_C}/xml`))[0], 404);
    assert.deepEqual(
      await recusa(`${base}/api/notas/${CHAVE_A}/pdf`),
      [404, { erro: "PDF em cache não é um arquivo da pasta de saída" }],
    );
    assert.equal(chamadas.length, 0);
  });
});

test("pasta autorizacao que aponta para fora da saída não é servida", async () => {
  await comPainel(async ({ base, root, outputDir, chamadas }) => {
    const fora = join(root, "fora");
    await mkdir(fora);
    await writeFile(join(fora, `${CHAVE_A}.xml`), XML_A);
    await rm(join(outputDir, "autorizacao"), { recursive: true });
    // Junction no Windows (não exige privilégio); symlink comum no resto.
    await symlink(fora, join(outputDir, "autorizacao"), "junction");

    const recusado = [404, { erro: "XML é link, não é arquivo ou resolve fora da pasta de saída; não é servido" }];
    assert.deepEqual(await recusa(`${base}/api/notas/${CHAVE_A}/xml`), recusado);
    assert.deepEqual(await recusa(`${base}/api/notas/${CHAVE_A}/pdf`), recusado);
    assert.equal(chamadas.length, 0);
  });
});

test("symlink de arquivo apontando para fora da saída não é servido", async (t) => {
  await comPainel(async ({ base, root, outputDir }) => {
    const segredo = join(root, "segredo.txt");
    await writeFile(segredo, "%PDF segredo %%EOF");
    try {
      await symlink(segredo, join(outputDir, "autorizacao", `${CHAVE_C}.xml`), "file");
      await symlink(segredo, join(outputDir, `danfse-${CHAVE_C}.pdf`), "file");
    } catch (err: unknown) {
      if ((err as NodeJS.ErrnoException).code !== "EPERM") throw err;
      t.skip("sem permissão para criar symlink");
      return;
    }

    assert.equal((await recusa(`${base}/api/notas/${CHAVE_C}/xml`))[0], 404);
    assert.equal((await recusa(`${base}/api/notas/${CHAVE_C}/pdf`))[0], 404);
  });
});

test("as rotas de arquivo não alteram o banco; só o PDF em cache aparece", async () => {
  await comPainel(async ({ base, dbPath, outputDir }) => {
    initDb(":memory:");
    const banco = readFileSync(dbPath);
    const arquivos = readdirSync(outputDir, { recursive: true }).map(String);

    assert.equal((await arquivo(`${base}/api/notas/${CHAVE_A}/xml`)).status, 200);
    assert.equal((await arquivo(`${base}/api/notas/${CHAVE_A}/pdf`)).status, 200);

    assert.deepEqual(readFileSync(dbPath), banco);
    assert.deepEqual(
      readdirSync(outputDir, { recursive: true }).map(String).sort(),
      [...arquivos, `danfse-${CHAVE_A}.pdf`].sort(),
    );
  });
});

async function comAvisosCalados(usar: () => Promise<void>): Promise<void> {
  const originalWarn = console.warn;
  console.warn = () => {};
  try {
    await usar();
  } finally {
    console.warn = originalWarn;
  }
}

test("PDF em cache truncado ou vazio é gerado de novo do XML", async () => {
  await comPainel(async ({ base, outputDir, chamadas }) => {
    await comAvisosCalados(async () => {
      const cache = join(outputDir, `danfse-${CHAVE_A}.pdf`);
      for (const ruim of ["", "%PDF pela metade"]) {
        await writeFile(cache, ruim);
        assert.equal((await arquivo(`${base}/api/notas/${CHAVE_A}/pdf`)).texto, PDF_FALSO);
        assert.equal(readFileSync(cache, "utf8"), PDF_FALSO);
      }
      assert.equal(chamadas.length, 2);

      await writeFile(join(outputDir, `danfse-${CHAVE_C}.pdf`), "");
      assert.deepEqual(
        await recusa(`${base}/api/notas/${CHAVE_C}/pdf`),
        [404, { erro: "PDF em cache corrompido e sem XML para gerar" }],
      );
    });
  });
});

test("se o cache não pode ser gravado, o PDF gerado é entregue e não sobra temporário", async () => {
  let destino = "";
  await comPainel(
    async ({ base, outputDir }) => {
      destino = join(outputDir, `danfse-${CHAVE_A}.pdf`);
      await comAvisosCalados(async () => {
        const resposta = await arquivo(`${base}/api/notas/${CHAVE_A}/pdf`);
        assert.deepEqual([resposta.status, resposta.texto], [200, PDF_FALSO]);
      });
      assert.deepEqual(daRaiz(outputDir), ["autorizacao", `danfse-${CHAVE_A}.pdf`]);
    },
    async () => {
      // Pasta não vazia no destino: o rename falha no Windows e no Linux.
      await mkdir(join(destino, "ocupado"), { recursive: true });
      return Buffer.from(PDF_FALSO);
    },
  );
});

test("os bytes do PDF não passam por conversão de texto", async () => {
  const binario = Buffer.concat([Buffer.from("%PDF-1.4\n"), Buffer.from([0xe2, 0xe3, 0xcf, 0xd3, 0x00]), Buffer.from("\n%%EOF\n")]);
  await comPainel(
    async ({ base, outputDir }) => {
      for (let i = 0; i < 2; i++) {
        const response = await fetch(`${base}/api/notas/${CHAVE_A}/pdf`);
        assert.deepEqual(Buffer.from(await response.arrayBuffer()), binario);
      }
      assert.deepEqual(readFileSync(join(outputDir, `danfse-${CHAVE_A}.pdf`)), binario);
    },
    async () => binario,
  );
});

test("pedidos simultâneos de chaves diferentes não dividem o PDF", async () => {
  let liberar!: () => void;
  const espera = new Promise<void>((resolve) => { liberar = resolve; });
  await comPainel(
    async ({ base, outputDir }) => {
      await writeFile(join(outputDir, "autorizacao", `${CHAVE_C}.xml`), XML_A.replace(CHAVE_A, CHAVE_C));
      const pedidos = [CHAVE_A, CHAVE_C].map((chave) => arquivo(`${base}/api/notas/${chave}/pdf`));
      await new Promise((resolve) => setTimeout(resolve, 200));
      liberar();
      const [a, c] = await Promise.all(pedidos);

      assert.equal(a.texto, `%PDF ${CHAVE_A} %%EOF`);
      assert.equal(c.texto, `%PDF ${CHAVE_C} %%EOF`);
    },
    async (xml) => {
      await espera;
      return Buffer.from(`%PDF ${/Id="NFS(\d{50})"/.exec(xml)![1]} %%EOF`);
    },
  );
});

test("sem gerador injetado, o painel usa o DANFSe local com o navegador do .env", async () => {
  const root = await mkdtemp(join(tmpdir(), "nfse-gerador-"));
  const outputDir = join(root, "saida");
  const envPath = join(root, ".env");
  await mkdir(join(outputDir, "autorizacao"), { recursive: true });
  await writeFile(join(outputDir, "autorizacao", `${CHAVE_A}.xml`), XML_A);
  await writeFile(envPath, `NFSE_DANFSE_BROWSER='${join(root, "nao-existe", "chrome")}'\n`);
  // A variável do shell venceria o .env.
  const anterior = process.env["NFSE_DANFSE_BROWSER"];
  delete process.env["NFSE_DANFSE_BROWSER"];
  const server = createServer(createPainelApp({ panelPort: 0, outputDir, envPath }));
  const originalError = console.error;
  console.error = () => {};
  try {
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const { port } = server.address() as AddressInfo;
    assert.deepEqual(
      await recusa(`http://127.0.0.1:${port}/api/notas/${CHAVE_A}/pdf`),
      [503, { erro: "navegador de NFSE_DANFSE_BROWSER não encontrado; baixe o XML" }],
    );
  } finally {
    console.error = originalError;
    await new Promise<void>((resolve) => server.close(() => resolve()));
    if (anterior !== undefined) process.env["NFSE_DANFSE_BROWSER"] = anterior;
    await rm(root, { recursive: true, force: true });
  }
});

const pausa = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));
const DEMOROU: [number, unknown] = [504, { erro: "geração do PDF demorou demais; baixe o XML" }];

test("geração que nunca termina responde 504 e a tentativa seguinte gera de novo", { timeout: 10_000 }, async () => {
  const geracoes: Array<() => Promise<Buffer>> = [() => new Promise<Buffer>(() => {}), geraPdfFalso];
  await comPainel(
    async ({ base, outputDir, chamadas }) => {
      const url = `${base}/api/notas/${CHAVE_A}/pdf`;
      assert.deepEqual(await recusa(url), DEMOROU);
      assert.deepEqual(daRaiz(outputDir), ["autorizacao"]);
      assert.equal((await arquivo(url)).texto, PDF_FALSO);
      assert.equal(chamadas.length, 2);
    },
    () => geracoes.shift()!(),
    100,
  );
});

test("resultado que chega depois do prazo não vai para o cache", async () => {
  let entregar!: (pdf: Buffer) => void;
  await comPainel(
    async ({ base, outputDir }) => {
      assert.deepEqual(await recusa(`${base}/api/notas/${CHAVE_A}/pdf`), DEMOROU);
      entregar(Buffer.from(PDF_FALSO));
      await pausa(100);
      assert.deepEqual(daRaiz(outputDir), ["autorizacao"]);
    },
    () => new Promise<Buffer>((resolve) => { entregar = resolve; }),
    100,
  );
});

test("chaves diferentes geram uma de cada vez e o prazo só conta a própria geração", async () => {
  let ativas = 0;
  let maximo = 0;
  await comPainel(
    async ({ base, outputDir, chamadas }) => {
      await writeFile(join(outputDir, "autorizacao", `${CHAVE_C}.xml`), XML_A.replace(CHAVE_A, CHAVE_C));
      // Somadas passam do prazo: quem espera na fila não pode estourar por isso.
      const respostas = await Promise.all(
        [CHAVE_A, CHAVE_C].map((chave) => arquivo(`${base}/api/notas/${chave}/pdf`)),
      );

      assert.deepEqual(respostas.map((r) => r.status), [200, 200]);
      assert.equal(chamadas.length, 2);
      assert.equal(maximo, 1);
    },
    async () => {
      maximo = Math.max(maximo, ++ativas);
      await pausa(500);
      ativas--;
      return Buffer.from(PDF_FALSO);
    },
    800,
  );
});

test("falha que chega depois do prazo ainda aparece no terminal", async () => {
  let falhar!: (err: Error) => void;
  const avisos: string[] = [];
  await comPainel(
    async ({ base }) => {
      const originalWarn = console.warn;
      console.warn = (mensagem: string) => { avisos.push(mensagem); };
      try {
        assert.deepEqual(await recusa(`${base}/api/notas/${CHAVE_A}/pdf`), DEMOROU);
        falhar(new Error("browser morreu tarde"));
        await pausa(50);
      } finally {
        console.warn = originalWarn;
      }
      assert.equal(avisos.filter((aviso) => aviso.includes("browser morreu tarde")).length, 1);
    },
    () => new Promise<Buffer>((_, rejeitar) => { falhar = rejeitar; }),
    100,
  );
});

test("XML vazio, só com espaços ou só com bytes nulos é recusado nas duas rotas", async () => {
  await comPainel(async ({ base, outputDir, chamadas }) => {
    await comAvisosCalados(async () => {
      for (const vazio of ["", "  \r\n\t ", "\0\0\0\0"]) {
        await writeFile(join(outputDir, "autorizacao", `${CHAVE_C}.xml`), vazio);
        for (const tipo of ["xml", "pdf"]) {
          assert.deepEqual(
            await recusa(`${base}/api/notas/${CHAVE_C}/${tipo}`),
            [422, { erro: "XML vazio na pasta de saída" }],
          );
        }
      }
    });
    assert.equal(chamadas.length, 0);
  });
});

test("o link do PDF não entrega a janela, e mês ou seção trocados soltam os arquivos", () => {
  const html = readFileSync(new URL("./painel.html", import.meta.url), "utf8");
  assert.match(html, /abrir\.rel = 'noopener';/);
  assert.match(html, /if \(atual !== 'fechamento'\) soltarArquivos\(\);/);
  // Antes de qualquer retorno antecipado ou erro.
  assert.match(html, /const pedido = \+\+pedidoFechamento;\s*soltarArquivos\(\);/);
});

test("o prazo do servidor passa do teto do navegador e o da página passa do servidor", () => {
  const html = readFileSync(new URL("./painel.html", import.meta.url), "utf8");
  assert.equal(PRAZO_GERACAO_PDF_MS, 70_000);
  assert.match(html, /const LIMITE_ARQUIVO_MS = 90_000;/);
});

/** As funções de download da página, com DOM, fetch e URL falsos. */
function paginaDeArquivos(responder: (url: string, sinal: AbortSignal) => Promise<unknown>) {
  const html = readFileSync(new URL("./painel.html", import.meta.url), "utf8").replace(/\r\n/g, "\n");
  const fonte = /const LIMITE_ARQUIVO_MS[\s\S]*?(?=\nfunction detalheDaNota)/.exec(html)?.[0];
  assert.ok(fonte, "funções de download não encontradas");

  const criados: string[] = [];
  const soltos: string[] = [];
  const baixados: string[] = [];
  const prazo = new AbortController();
  const no = (texto = "") => ({ texto, filhos: [] as any[] });
  const status = () => {
    let texto = "";
    const filhos: any[] = [];
    return {
      dataset: {} as Record<string, string>,
      filhos,
      get textContent() { return texto; },
      set textContent(valor: string) { texto = valor; filhos.length = 0; },
      append(filho: unknown) { filhos.push(filho); },
    };
  };
  const linha = () => {
    const porTipo = { pdf: status(), xml: status() };
    return {
      isConnected: true,
      dataset: { chave: CHAVE_A, temXml: "1" },
      status: porTipo,
      querySelector: (seletor: string) => porTipo[seletor.endsWith("pdf") ? "pdf" : "xml"],
    };
  };
  const funcoes = new Function(
    "fetch", "URL", "document", "elemento", "botao", "AbortSignal", "console", "setTimeout",
    `${fonte}\nreturn { baixarArquivo, soltarArquivos };`,
  )(
    (url: string, opcoes: { signal: AbortSignal }) => responder(url, opcoes.signal),
    {
      createObjectURL: () => { criados.push(`blob:${criados.length + 1}`); return criados.at(-1); },
      revokeObjectURL: (url: string) => { soltos.push(url); },
    },
    { createElement: () => ({ click() { baixados.push((this as any).href); } }) },
    (_tag: string, texto: string) => no(texto),
    (texto: string) => no(texto),
    { any: (sinais: AbortSignal[]) => AbortSignal.any(sinais), timeout: () => prazo.signal },
    { error() {} },
    () => {},
  );
  return { ...funcoes, linha, criados, soltos, baixados, prazo };
}

const respostaOk = async () => ({ ok: true, status: 200, blob: async () => ({}) });
const respostaErro = (status: number) => async () => ({ ok: false, status, json: async () => ({ erro: "motivo" }) });
const oferta = (linha: { status: { pdf: { filhos: Array<{ texto: string }> } } }) =>
  linha.status.pdf.filhos.map((filho) => filho.texto);

test("Baixar o XML só é oferecido quando a falha é do PDF", async () => {
  for (const [codigo, esperado] of [
    [500, ["Baixar o XML"]], [503, ["Baixar o XML"]], [504, ["Baixar o XML"]], [404, []], [422, []],
  ] as Array<[number, string[]]>) {
    const pagina = paginaDeArquivos(respostaErro(codigo));
    const linha = pagina.linha();
    await pagina.baixarArquivo(linha, "pdf");
    assert.deepEqual(oferta(linha), esperado, String(codigo));
    assert.equal(linha.status.pdf.textContent, "PDF indisponível: motivo ");
  }
});

test("o link do PDF e o XML de reserva dizem de qual Nota são", async () => {
  for (const [resposta, esperado] of [
    [respostaOk, "Abrir o PDF da Nota 801, chave final 000801"],
    [respostaErro(500), "Baixar o XML da Nota 801, chave final 000801"],
  ] as const) {
    const pagina = paginaDeArquivos(resposta);
    const linha = pagina.linha();
    Object.assign(linha.dataset, { deQual: " da Nota 801, chave final 000801" });
    await pagina.baixarArquivo(linha, "pdf");
    assert.equal(linha.status.pdf.filhos.at(-1)!.ariaLabel, esperado);
  }
});

test("pedido sem resposta estoura o prazo da página, diz o motivo e libera o botão", async () => {
  const pagina = paginaDeArquivos((_url, sinal) => new Promise((_, rejeitar) => {
    sinal.addEventListener("abort", () => rejeitar(sinal.reason));
  }));
  const linha = pagina.linha();
  const pedido = pagina.baixarArquivo(linha, "pdf");
  pagina.prazo.abort(new DOMException("estourou", "TimeoutError"));
  await pedido;

  assert.equal(linha.status.pdf.textContent, "PDF indisponível: o painel demorou demais para responder; tente de novo. ");
  assert.deepEqual(oferta(linha), ["Baixar o XML"]);
  assert.equal(linha.status.pdf.dataset.ocupado, undefined);
});

test("resposta que chega depois de trocar de mês ou seção não baixa nem guarda nada", async () => {
  for (const trocar of [
    (pagina: any) => pagina.soltarArquivos(),
    (_pagina: any, linha: any) => { linha.isConnected = false; },
  ]) {
    // Troca durante o fetch e durante a leitura do corpo.
    for (const durante of ["fetch", "corpo"]) {
      let linha: any;
      const pagina: any = paginaDeArquivos(async () => {
        if (durante === "fetch") trocar(pagina, linha);
        return { ok: true, status: 200, blob: async () => { if (durante === "corpo") trocar(pagina, linha); return {}; } };
      });
      linha = pagina.linha();
      await pagina.baixarArquivo(linha, "pdf");

      assert.deepEqual([pagina.baixados, linha.status.pdf.filhos], [[], []], durante);
      assert.deepEqual(pagina.soltos, pagina.criados);
    }
  }
});

test("trocar de tela cancela o pedido que está a caminho", async () => {
  let sinal!: AbortSignal;
  const pagina = paginaDeArquivos((_url, recebido) => new Promise((_, rejeitar) => {
    sinal = recebido;
    recebido.addEventListener("abort", () => rejeitar(recebido.reason));
  }));
  const linha = pagina.linha();
  const pedido = pagina.baixarArquivo(linha, "pdf");
  pagina.soltarArquivos();

  assert.equal(sinal.aborted, true);
  await pedido;
  assert.equal(linha.status.pdf.dataset.ocupado, undefined);
});

test("o endereço do PDF é solto ao pedir de novo na linha e ao trocar de tela", async () => {
  const pagina = paginaDeArquivos(respostaOk);
  const linha = pagina.linha();
  const outra = pagina.linha();

  await pagina.baixarArquivo(linha, "pdf");
  await pagina.baixarArquivo(outra, "pdf");
  assert.deepEqual(pagina.soltos, []);
  await pagina.baixarArquivo(linha, "pdf");
  assert.deepEqual(pagina.soltos, ["blob:1"]);
  pagina.soltarArquivos();
  assert.deepEqual(pagina.soltos.sort(), ["blob:1", "blob:2", "blob:3"]);
  assert.deepEqual(pagina.baixados, ["blob:1", "blob:2", "blob:3"]);
});

test("HEAD no PDF nunca gera: 404 sem cache, cabeçalhos com cache", async () => {
  await comPainel(async ({ base, outputDir, chamadas }) => {
    const url = `${base}/api/notas/${CHAVE_A}/pdf`;
    assert.equal((await fetch(url, { method: "HEAD" })).status, 404);
    await writeFile(join(outputDir, `danfse-${CHAVE_A}.pdf`), PDF_FALSO);
    const comCache = await fetch(url, { method: "HEAD" });

    assert.equal(comCache.status, 200);
    assert.equal(comCache.headers.get("content-type"), "application/pdf");
    assert.equal(chamadas.length, 0);
  });
});

/** false: a plataforma não deixa criar o symlink. */
async function ligar(alvo: string, caminho: string): Promise<boolean> {
  try {
    await symlink(alvo, caminho, "file");
    return true;
  } catch (err: unknown) {
    if ((err as NodeJS.ErrnoException).code !== "EPERM") throw err;
    return false;
  }
}

test("symlink quebrado no nome do PDF ou do XML é recusado, sem gerar nem sobrescrever", async (t) => {
  await comPainel(async ({ base, root, outputDir, chamadas }) => {
    const pdf = join(outputDir, `danfse-${CHAVE_A}.pdf`);
    if (!(await ligar(join(root, "nao-existe.pdf"), pdf))) return t.skip("sem permissão para criar symlink");
    await ligar(join(root, "nao-existe.xml"), join(outputDir, "autorizacao", `${CHAVE_C}.xml`));

    await comAvisosCalados(async () => {
      assert.deepEqual(
        await recusa(`${base}/api/notas/${CHAVE_A}/pdf`),
        [404, { erro: "PDF em cache não é um arquivo da pasta de saída" }],
      );
      assert.deepEqual(
        await recusa(`${base}/api/notas/${CHAVE_C}/xml`),
        [404, { erro: "XML é link, não é arquivo ou resolve fora da pasta de saída; não é servido" }],
      );
    });
    assert.equal(chamadas.length, 0);
    assert.equal(lstatSync(pdf).isSymbolicLink(), true);
  });
});

test("caminho que passa por arquivo ou por link em círculo responde 404, não 500", async () => {
  await comPainel(async ({ base, outputDir }) => {
    const autorizacao = join(outputDir, "autorizacao");
    await rm(autorizacao, { recursive: true });
    await writeFile(autorizacao, "arquivo no lugar da pasta");
    await comAvisosCalados(async () => {
      assert.equal((await recusa(`${base}/api/notas/${CHAVE_A}/xml`))[0], 404);

      await rm(autorizacao);
      await symlink(autorizacao, autorizacao, "junction");
      assert.equal((await recusa(`${base}/api/notas/${CHAVE_A}/xml`))[0], 404);
      assert.equal((await recusa(`${base}/api/notas/${CHAVE_A}/pdf`))[0], 404);
    });
    await rm(autorizacao);
  });
});

async function notaListada(base: string, competencia = "2026-09") {
  const response = await fetch(`${base}/api/notas?competencia=${competencia}`);
  const { notas } = (await response.json()) as { notas: Array<Record<string, unknown>> };
  const { temXml, temPdf, competenciaEstimada, valor } = notas[0];
  return { temXml, temPdf, competenciaEstimada, valor };
}

test("a lista trata como ausente o XML que resolve fora da saída, com aviso", async () => {
  await comPainel(async ({ base, root, outputDir }) => {
    const fora = join(root, "fora");
    await mkdir(fora);
    await writeFile(join(fora, `${CHAVE_A}.xml`), XML_A);
    await rm(join(outputDir, "autorizacao"), { recursive: true });
    await symlink(fora, join(outputDir, "autorizacao"), "junction");
    const avisos: string[] = [];
    const originalWarn = console.warn;
    console.warn = (mensagem: string) => { avisos.push(mensagem); };
    try {
      // Valor da Venda, não do XML de fora.
      assert.deepEqual(await notaListada(base), { temXml: false, temPdf: false, competenciaEstimada: true, valor: 10 });
    } finally {
      console.warn = originalWarn;
    }
    assert.equal(avisos.filter((aviso) => aviso.includes("XML não usado") && aviso.includes(CHAVE_A)).length, 1);
  });
});

test("temPdf só vale para arquivo regular, dentro da saída e não vazio", async () => {
  await comPainel(async ({ base, root, outputDir }) => {
    const pdf = join(outputDir, `danfse-${CHAVE_A}.pdf`);
    await writeFile(pdf, "");
    await comAvisosCalados(async () => {
      assert.equal((await notaListada(base, "2026-10")).temPdf, false);
      await writeFile(pdf, PDF_FALSO);
      assert.equal((await notaListada(base, "2026-10")).temPdf, true);

      await rm(pdf);
      await writeFile(join(root, "fora.pdf"), PDF_FALSO);
      if (await ligar(join(root, "fora.pdf"), pdf)) assert.equal((await notaListada(base, "2026-10")).temPdf, false);
    });
  });
});

test("a linha da Nota abre por um botão com aria-expanded e a cópia é anunciada", () => {
  const html = readFileSync(new URL("./painel.html", import.meta.url), "utf8");
  assert.match(html, /setAttribute\('aria-expanded'/);
  assert.match(html, /setAttribute\('aria-controls'/);
  assert.match(html, /setAttribute\('role', 'status'\)/);
  assert.match(html, /navigator\.clipboard\.writeText/);
});

test("gravarPdfEmCache recusa chave que não tem 50 dígitos e não escreve nada", async () => {
  const outputDir = await mkdtemp(join(tmpdir(), "nfse-cache-chave-"));
  try {
    await assert.rejects(gravarPdfEmCache(outputDir, "../../fora", Buffer.from("%PDF %%EOF")), /chave de acesso inválida/);
    assert.deepEqual(readdirSync(outputDir), []);
  } finally {
    await rm(outputDir, { recursive: true, force: true });
  }
});