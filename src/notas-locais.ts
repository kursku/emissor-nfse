/**
 * Modelo de leitura das Notas: registro do banco + Venda + XML autorizado local.
 * Abre o banco como somente leitura; o único arquivo gravado é o PDF em cache na pasta de saída.
 */
import { randomBytes } from 'node:crypto';
import { existsSync } from 'node:fs';
import type { Stats } from 'node:fs';
import { lstat, readFile, realpath, rename, rm, writeFile } from 'node:fs/promises';
import { isAbsolute, join, relative, sep } from 'node:path';
import { DatabaseSync } from 'node:sqlite';

import xml2js from 'xml2js';

import { chaveAcessoValida } from './chave-acesso.js';
import { DanfseBrowserUnavailableError, exigirPdf, parseDanfse } from './danfse.js';
import { mascaraDoc, mascararDocumentos } from './mascara.js';
import { momentoSP } from './montar-dps.js';
import { parseValorMonetario } from './valor-monetario.js';

export interface NotaListada {
  nNFSe: string | null;
  ndps: number;
  chave: string;
  emitidaEm: string | null;
  competencia: string;
  competenciaEstimada: boolean;
  tomador: string | null;
  documentoMascarado: string;
  valor: number | null;
  /** XML com tpAmb=2: aparece na lista, fora do total e da quantidade. */
  homologacao: boolean;
  idVenda: string | null;
  temXml: boolean;
  temPdf: boolean;
}

export interface CompetenciaResumo {
  competencia: string;
  total: number;
  quantidade: number;
  estimada: boolean;
}

interface Registro {
  chave_acesso: string;
  ndps: number;
  id_venda: string | null;
  emitida_em: string | null;
  valor: number | null;
  nome: string | null;
  cpf_cnpj: string | null;
  data_venda: string | null;
}

const caminhoDoXml = (outputDir: string, chave: string) => join(outputDir, 'autorizacao', `${chave}.xml`);
const caminhoDoPdf = (outputDir: string, chave: string) => join(outputDir, `danfse-${chave}.pdf`);

type CamposDoXml = Pick<NotaListada, 'nNFSe' | 'competencia' | 'tomador' | 'documentoMascarado' | 'valor' | 'homologacao'>;

function avisar(oQue: string, chave: string, err: unknown): void {
  const motivo = err instanceof Error ? err.message : String(err);
  console.warn(mascararDocumentos(`[notas] ${oQue}, chave ${chave}: `) + mascararDocumentos(motivo));
}

// O parser do DANFSe corta o nome para a impressão e deixa referências numéricas cruas.
async function nomeDoTomador(xml: string): Promise<string | null> {
  const raiz = await xml2js.parseStringPromise(xml, { explicitArray: false });
  // Os mesmos envelopes que o parser do DANFSe aceita.
  const nfse = raiz.NFSe ?? raiz.retNFSe?.NFSe ?? raiz.NFSeProc?.NFSe ?? raiz;
  const nome: unknown = (nfse.infNFSe ?? nfse).DPS?.infDPS?.toma?.xNome;
  return typeof nome === 'string' ? nome.trim() || null : null;
}

// Date.UTC rola 30/02 para março: a data só é real se sobreviver à conversão.
function dataReal(ano: string, mes: string, dia: string): boolean {
  return new Date(Date.UTC(+ano, +mes - 1, +dia)).toISOString().startsWith(`${ano}-${mes}-${dia}`);
}

/** O parser do DANFSe devolve texto formatado para impressão; aqui volta a ser dado. */
async function lerCamposDoXml(xml: string, chave: string): Promise<CamposDoXml> {
  const dados = await parseDanfse(xml);
  if (dados.chaveAcesso !== chave) throw new Error('chave do XML diverge da Nota');
  const data = /^(\d{2})\/(\d{2})\/(\d{4})$/.exec(dados.dCompet);
  if (!data || !dataReal(data[3], data[2], data[1])) throw new Error('dCompet ausente ou inválida');
  return {
    nNFSe: dados.nNFSe,
    competencia: `${data[3]}-${data[2]}`,
    // XML sem <toma> é válido.
    // O xml2js é mais estrito que o parser do DANFSe: se recusar, só o nome degrada.
    tomador: await nomeDoTomador(xml).catch((err: unknown) => {
      avisar('nome do tomador pode estar cortado', chave, err);
      const nome = dados.tomador?.xNome;
      return nome && nome !== '-' ? nome : null;
    }),
    documentoMascarado: mascaraDoc(dados.tomador?.doc),
    valor: parseValorMonetario(dados.vServ.replace(/^R\$\s*/, '')),
    homologacao: dados.tpAmb === 'Homologação',
  };
}

// Cada parse custa alguns ms e toda consulta passa por todos os XMLs: guarda enquanto o arquivo
// não muda, inclusive a recusa (null), para um XML ruim avisar uma vez só.
const jaLidos = new Map<string, { versao: string; campos: Promise<CamposDoXml | null> }>();

async function lerXmlAutorizado(caminho: string, versao: string, chave: string): Promise<CamposDoXml | null> {
  const guardado = jaLidos.get(caminho);
  if (guardado?.versao === versao) return guardado.campos;
  // Falha de leitura (arquivo preso, permissão) fica fora do cache: pode passar sem o arquivo mudar.
  const xml = await readFile(caminho, 'utf8');
  // Outra consulta pode ter começado o parse enquanto esta lia o arquivo.
  const emAndamento = jaLidos.get(caminho);
  if (emAndamento?.versao === versao) return emAndamento.campos;
  const campos = lerCamposDoXml(xml, chave).catch((err: unknown) => {
    avisar('XML não usado', chave, err);
    return null;
  });
  jaLidos.set(caminho, { versao, campos });
  return campos;
}

// Só ISO: data pura, ou data e hora com Z ou offset. Outro formato não se adivinha.
const DATA_ISO = /^(\d{4})-(\d{2})-(\d{2})(T\d{2}:\d{2}(:\d{2}(\.\d+)?)?(Z|[+-]\d{2}:\d{2}))?$/;

function mesDeEmissao(data: string | null, coluna: 'emitida_em' | 'data_venda', ndps: number): string | null {
  if (!data) return null;
  const partes = DATA_ISO.exec(data);
  if (partes) {
    const [, ano, mes, dia, hora] = partes;
    const instante = new Date(data);
    if (dataReal(ano, mes, dia) && !Number.isNaN(instante.getTime())) {
      return hora ? momentoSP(instante).dCompet.slice(0, 7) : `${ano}-${mes}`;
    }
  }
  console.warn(`[notas] ${coluna} ilegível, ignorada, nDPS ${ndps}`);
  return null;
}

/** Arredonda uma vez, para a linha e o total saírem do mesmo número. Sem número utilizável: null. */
function valorDaVenda(valor: unknown, ndps: number): number | null {
  if (valor === null) return null;
  // A coluna é REAL, mas o SQLite aceita texto e infinito.
  if (typeof valor === 'number' && Number.isFinite(valor)) {
    // Resíduo de ponto flutuante: o parser não lê notação exponencial.
    if (Math.abs(valor) < 0.005) return 0;
    try {
      return Math.sign(valor) * parseValorMonetario(Math.abs(valor));
    } catch {
      // Grande demais para centavos: avisa abaixo.
    }
  }
  console.warn(`[notas] valor da Venda inutilizável, nDPS ${ndps}`);
  return null;
}

const RECUSADO = 'link, não é arquivo ou resolve fora da pasta de saída';

/** null: não existe. 'recusado': é link (mesmo quebrado), não é arquivo regular ou resolve fora da saída. */
async function localizarNaSaida(
  outputDir: string,
  caminho: string,
): Promise<{ real: string; info: Stats } | 'recusado' | null> {
  try {
    const info = await lstat(caminho);
    if (!info.isFile()) return 'recusado';
    // O arquivo pode ser comum e a pasta dele ser um link para fora.
    const real = await realpath(caminho);
    const dentro = relative(await realpath(outputDir), real);
    if (dentro === '..' || dentro.startsWith(`..${sep}`) || isAbsolute(dentro)) return 'recusado';
    return { real, info };
  } catch (err: unknown) {
    const { code } = err as NodeJS.ErrnoException;
    // ENOTDIR: um pedaço do caminho é arquivo. ELOOP: links em círculo.
    if (code === 'ENOTDIR') console.warn('[notas] um pedaço do caminho na pasta de saída é arquivo, não pasta');
    if (code === 'ENOENT' || code === 'ENOTDIR') return null;
    if (code === 'ELOOP') return 'recusado';
    throw err;
  }
}

async function temPdfEmCache(outputDir: string, chave: string): Promise<boolean> {
  try {
    const achado = await localizarNaSaida(outputDir, caminhoDoPdf(outputDir, chave));
    if (achado === 'recusado') avisar('PDF não usado', chave, RECUSADO);
    return achado !== null && achado !== 'recusado' && achado.info.size > 0;
  } catch (err: unknown) {
    avisar('PDF não usado', chave, err);
    return false;
  }
}

async function montarNota(registro: Registro, outputDir: string): Promise<NotaListada | null> {
  const chave = registro.chave_acesso;
  let temXml = false;
  let doXml: CamposDoXml | null = null;
  // A chave vira nome de arquivo: só toca o disco com 50 dígitos.
  const chaveOk = chaveAcessoValida(chave);
  if (chaveOk) {
    try {
      const achado = await localizarNaSaida(outputDir, caminhoDoXml(outputDir, chave));
      if (achado === 'recusado') {
        avisar('XML não usado', chave, RECUSADO);
      } else if (achado) {
        temXml = true;
        doXml = await lerXmlAutorizado(achado.real, `${achado.info.mtimeMs}:${achado.info.size}`, chave);
      }
    } catch (err: unknown) {
      if ((err as NodeJS.ErrnoException).code !== 'ENOENT') avisar('XML não usado', chave, err);
    }
  }

  const mesDaNota = mesDeEmissao(registro.emitida_em, 'emitida_em', registro.ndps);
  const competencia = doXml?.competencia
    ?? mesDaNota
    ?? mesDeEmissao(registro.data_venda, 'data_venda', registro.ndps);
  if (!competencia) {
    console.warn(`[notas] Nota sem data legível fora do Fechamento, nDPS ${registro.ndps}`);
    return null;
  }

  return {
    nNFSe: doXml?.nNFSe ?? null,
    ndps: registro.ndps,
    chave,
    // Data recusada não vai para a tela, que a formataria como se valesse.
    emitidaEm: mesDaNota ? registro.emitida_em : null,
    competencia,
    competenciaEstimada: !doXml,
    tomador: doXml ? doXml.tomador : registro.nome,
    documentoMascarado: doXml ? doXml.documentoMascarado : mascaraDoc(registro.cpf_cnpj),
    valor: doXml ? doXml.valor : valorDaVenda(registro.valor, registro.ndps),
    // Sem XML não há como saber o ambiente.
    homologacao: doXml?.homologacao ?? false,
    idVenda: registro.id_venda,
    temXml,
    temPdf: chaveOk && await temPdfEmCache(outputDir, chave),
  };
}

async function lerNotas(dbPath: string, outputDir: string): Promise<NotaListada[]> {
  if (!existsSync(dbPath)) return [];
  // Mesma espera do store.ts: uma trava curta de quem grava não vira erro.
  const db = new DatabaseSync(dbPath, { readOnly: true, timeout: 5000 });
  let registros: Registro[];
  try {
    registros = db.prepare(`
      SELECT n.chave_acesso, n.ndps, n.id_venda, n.emitida_em, v.valor, v.nome, v.cpf_cnpj, v.data_venda
      FROM notas n LEFT JOIN vendas v ON v.id_venda = n.id_venda
      ORDER BY n.emitida_em, n.ndps
    `).all() as unknown as Registro[];
  } finally {
    db.close();
  }
  const notas: NotaListada[] = [];
  for (const registro of registros) {
    const nota = await montarNota(registro, outputDir);
    if (nota) notas.push(nota);
  }
  return notas;
}

// Homologação não tem valor fiscal. Soma em centavos para o total não carregar resíduo binário.
function fechar(notas: NotaListada[]): { total: number; quantidade: number } {
  const fiscais = notas.filter((nota) => !nota.homologacao);
  const centavos = fiscais.reduce((soma, nota) => soma + Math.round((nota.valor ?? 0) * 100), 0);
  return { total: centavos / 100, quantidade: fiscais.length };
}

export async function listarCompetencias(dbPath: string, outputDir: string): Promise<CompetenciaResumo[]> {
  const porMes = new Map<string, NotaListada[]>();
  for (const nota of await lerNotas(dbPath, outputDir)) {
    const grupo = porMes.get(nota.competencia);
    if (grupo) grupo.push(nota);
    else porMes.set(nota.competencia, [nota]);
  }
  return [...porMes]
    .sort(([a], [b]) => b.localeCompare(a))
    .map(([competencia, notas]) => ({
      competencia,
      ...fechar(notas),
      estimada: notas.some((nota) => nota.competenciaEstimada),
    }));
}

export async function notasDaCompetencia(dbPath: string, outputDir: string, competencia: string) {
  const notas = (await lerNotas(dbPath, outputDir)).filter((nota) => nota.competencia === competencia);
  return { competencia, notas, ...fechar(notas) };
}

/** Recusa de entrega de um arquivo da Nota; a mensagem vai para a tela. */
export class ArquivoDaNotaError extends Error {
  constructor(
    readonly status: 404 | 422 | 500 | 503 | 504,
    motivo: string,
    options?: ErrorOptions,
  ) {
    super(motivo, options);
    this.name = 'ArquivoDaNotaError';
  }
}

async function lerDaSaida(outputDir: string, caminho: string): Promise<Buffer | 'recusado' | null> {
  const achado = await localizarNaSaida(outputDir, caminho);
  if (achado === null) return null;
  if (achado === 'recusado') return 'recusado';
  // O arquivo pode sumir entre a conferência e a leitura: é ausência, não falha.
  return readFile(achado.real).catch((err: NodeJS.ErrnoException) => {
    if (err.code === 'ENOENT') return null;
    throw err;
  });
}

// A chave vira nome de arquivo: quem chama precisa ter validado os 50 dígitos.
function exigirChave(chave: string): void {
  if (!chaveAcessoValida(chave)) throw new Error('chave de acesso inválida');
}

async function lerXmlDaSaida(outputDir: string, chave: string, ausente: string): Promise<Buffer> {
  const xml = await lerDaSaida(outputDir, caminhoDoXml(outputDir, chave));
  if (Buffer.isBuffer(xml)) {
    // Queda de energia pode deixar o arquivo só com bytes nulos, que o trim não tira.
    if (xml.toString('utf8').replaceAll('\0', '').trim()) return xml;
    avisar('XML recusado', chave, 'arquivo vazio');
    throw new ArquivoDaNotaError(422, 'XML vazio na pasta de saída');
  }
  if (xml === null) throw new ArquivoDaNotaError(404, ausente);
  avisar('XML recusado', chave, RECUSADO);
  throw new ArquivoDaNotaError(404, 'XML é link, não é arquivo ou resolve fora da pasta de saída; não é servido');
}

export async function xmlDaNota(outputDir: string, chave: string): Promise<Buffer> {
  exigirChave(chave);
  return lerXmlDaSaida(outputDir, chave, 'XML autorizado não encontrado na pasta de saída');
}

// Versões anteriores gravavam sem renomear: pode haver cache pela metade.
function pdfInteiro(bytes: Buffer, chave: string): boolean {
  try {
    exigirPdf(bytes);
    return true;
  } catch (err: unknown) {
    avisar('PDF em cache corrompido', chave, err);
    return false;
  }
}

/** Só o que já está em cache: nunca gera (HEAD). */
export async function pdfEmCache(outputDir: string, chave: string): Promise<Buffer> {
  exigirChave(chave);
  const guardado = await lerDaSaida(outputDir, caminhoDoPdf(outputDir, chave));
  if (Buffer.isBuffer(guardado) && pdfInteiro(guardado, chave)) return guardado;
  throw new ArquivoDaNotaError(404, 'sem PDF em cache');
}

export type GerarPdf = (xml: string) => Promise<Buffer>;

/**
 * Teto de uma geração, acima dos 60 s do execFile no danfse.ts. Chrome preso pode nunca fechar
 * os pipes, e a promessa não termina.
 */
export const PRAZO_GERACAO_PDF_MS = 70_000;

// Só desiste de esperar: o processo do navegador continua por conta do danfse.ts.
async function comPrazo(geracao: Promise<Buffer>, prazoMs: number, chave: string): Promise<Buffer> {
  let relogio: NodeJS.Timeout | undefined;
  const estouro = new Promise<never>((_, rejeitar) => {
    relogio = setTimeout(() => {
      // O desfecho que chegar depois não serve mais, mas diz se o navegador travou, quebrou ou só demorou.
      geracao.then(
        () => avisar('PDF pronto depois do prazo, descartado', chave, `prazo de ${prazoMs} ms`),
        (err: unknown) => avisar('geração abandonada falhou', chave, err),
      );
      rejeitar(new ArquivoDaNotaError(
        504,
        'geração do PDF demorou demais; baixe o XML',
        { cause: new Error(`sem resposta em ${prazoMs} ms`) },
      ));
    }, prazoMs);
  });
  try {
    return await Promise.race([geracao, estouro]);
  } finally {
    clearTimeout(relogio);
  }
}

// Uma geração por vez: vários cliques não abrem vários navegadores (salvo o que sobrar de um estouro).
let filaDeGeracao: Promise<unknown> = Promise.resolve();

function naFila<T>(tarefa: () => Promise<T>): Promise<T> {
  const vez = filaDeGeracao.then(tarefa);
  filaDeGeracao = vez.catch(() => {});
  return vez;
}

async function lerOuGerarPdf(outputDir: string, chave: string, gerar: GerarPdf, prazoMs: number): Promise<Buffer> {
  const destino = caminhoDoPdf(outputDir, chave);
  const guardado = await lerDaSaida(outputDir, destino);
  if (guardado === 'recusado') {
    avisar('PDF em cache recusado', chave, RECUSADO);
    throw new ArquivoDaNotaError(404, 'PDF em cache não é um arquivo da pasta de saída');
  }
  if (guardado && pdfInteiro(guardado, chave)) return guardado;

  const ausente = guardado ? 'PDF em cache corrompido e sem XML para gerar' : 'sem PDF em cache e sem XML para gerar';
  const xml = (await lerXmlDaSaida(outputDir, chave, ausente)).toString('utf8');
  try {
    if ((await parseDanfse(xml)).chaveAcesso !== chave) throw new Error('chave do XML diverge da Nota');
  } catch (err: unknown) {
    throw new ArquivoDaNotaError(422, 'XML inválido para gerar o PDF; baixe o XML', { cause: err });
  }

  let pdf: Buffer;
  try {
    // O prazo começa quando a vez chega, não quando o pedido entra na fila.
    pdf = exigirPdf(await naFila(() => comPrazo(gerar(xml), prazoMs, chave)));
  } catch (err: unknown) {
    if (err instanceof ArquivoDaNotaError) throw err;
    if (!(err instanceof DanfseBrowserUnavailableError)) {
      throw new ArquivoDaNotaError(500, 'falha ao gerar o PDF; baixe o XML', { cause: err });
    }
    const qual = err.kind === 'configured' ? 'navegador de NFSE_DANFSE_BROWSER' : 'navegador';
    throw new ArquivoDaNotaError(503, `${qual} não encontrado; baixe o XML`, { cause: err });
  }
  // Falha ao guardar não descarta o PDF já gerado: só fica sem cache.
  await gravarPdfEmCache(outputDir, chave, pdf)
    .catch((err: unknown) => avisar('PDF não foi guardado em cache', chave, err));
  return pdf;
}

/**
 * Único escritor de danfse-<chave>.pdf (painel e e-mail). Grava ao lado e renomeia:
 * PDF pela metade nunca fica com o nome que vale como cache.
 */
export async function gravarPdfEmCache(outputDir: string, chave: string, pdf: Buffer): Promise<void> {
  exigirChave(chave);
  const temporario = join(outputDir, `.danfse-${chave}.${randomBytes(6).toString('hex')}.tmp`);
  try {
    await writeFile(temporario, pdf, { flag: 'wx' });
    await rename(temporario, caminhoDoPdf(outputDir, chave));
  } finally {
    await rm(temporario, { force: true }).catch((err: unknown) => avisar('temporário do PDF ficou na pasta', chave, err));
  }
}

const pdfsEmAndamento = new Map<string, Promise<Buffer>>();

/** DANFSe em cache ou gerado do XML local (nunca ADN). Pedidos simultâneos dividem a mesma geração. */
export function pdfDaNota(
  outputDir: string,
  chave: string,
  gerar: GerarPdf,
  prazoMs = PRAZO_GERACAO_PDF_MS,
): Promise<Buffer> {
  exigirChave(chave);
  const destino = caminhoDoPdf(outputDir, chave);
  let pedido = pdfsEmAndamento.get(destino);
  if (!pedido) {
    pedido = lerOuGerarPdf(outputDir, chave, gerar, prazoMs).finally(() => pdfsEmAndamento.delete(destino));
    pdfsEmAndamento.set(destino, pedido);
  }
  return pedido;
}
