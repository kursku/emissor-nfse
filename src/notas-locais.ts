/**
 * Modelo de leitura das Notas: registro do banco + Venda + XML autorizado local.
 * Abre o banco como somente leitura; o único arquivo gravado é o PDF em cache na pasta de saída.
 */
import { randomBytes } from 'node:crypto';
import { existsSync } from 'node:fs';
import type { Stats } from 'node:fs';
import type { FileHandle } from 'node:fs/promises';
import { lstat, open, readdir, readFile, realpath, rename, rm, writeFile } from 'node:fs/promises';
import { basename, isAbsolute, join, relative, sep } from 'node:path';
import { DatabaseSync } from 'node:sqlite';

import xml2js from 'xml2js';

import { chaveAcessoValida } from './chave-acesso.js';
import { DanfseBrowserUnavailableError, exigirPdf, parseDanfse, PDF_JANELA_DO_FIM } from './danfse.js';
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

/** XML autorizado na pasta de saída sem registro em `notas`: avisado, nunca somado. */
export interface NotaOrfa {
  chave: string;
  ndps: number | null;
  nNFSe: string | null;
  tomador: string | null;
  valor: number | null;
  homologacao: boolean;
  temXml: boolean;
  temPdf: boolean;
}

/** O que a busca de órfãs não conseguiu olhar. Não tem mês: vale para o Fechamento inteiro. */
export interface FalhasDaBusca {
  /** XMLs sem registro que não puderam ser lidos como Nota autorizada. */
  xmlsNaoLidos: number;
  /** Presente só quando a pasta não pôde ser listada: o motivo. */
  orfasIndisponiveis?: string;
}

export interface CompetenciaResumo {
  competencia: string;
  total: number;
  quantidade: number;
  estimada: boolean;
  orfas: number;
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

/** XML mais novo que isto pode ser de uma emissão que ainda não chegou ao banco: não é órfã nem "não lido". */
export const IDADE_MINIMA_DA_ORFA_MS = 60_000;

type CamposDoXml = Pick<NotaListada, 'nNFSe' | 'competencia' | 'tomador' | 'documentoMascarado' | 'valor' | 'homologacao'>
  // No registro o nDPS vem do banco; o do XML só serve à órfã.
  & { ndps: number | null };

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

// Acima de 2^53 o número sairia diferente do que está no XML.
function inteiroSeguro(texto: string): number | null {
  const numero = /^\d+$/.test(texto) ? Number(texto) : NaN;
  return Number.isSafeInteger(numero) ? numero : null;
}

/** O parser do DANFSe devolve texto formatado para impressão; aqui volta a ser dado. */
async function lerCamposDoXml(xml: string, chave: string): Promise<CamposDoXml> {
  const dados = await parseDanfse(xml);
  if (dados.chaveAcesso !== chave) throw new Error('chave do XML diverge da Nota');
  const data = /^(\d{2})\/(\d{2})\/(\d{4})$/.exec(dados.dCompet);
  if (!data || !dataReal(data[3], data[2], data[1])) throw new Error('dCompet ausente ou inválida');
  return {
    nNFSe: dados.nNFSe,
    ndps: inteiroSeguro(dados.nDPS),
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

async function lerXmlAutorizado(
  caminho: string,
  { real, info }: { real: string; info: Stats },
  chave: string,
): Promise<CamposDoXml | null> {
  const versao = `${info.mtimeMs}:${info.size}`;
  const guardado = jaLidos.get(caminho);
  if (guardado?.versao === versao) return guardado.campos;
  // Falha de leitura (arquivo preso, permissão) fica fora do cache: pode passar sem o arquivo mudar.
  const xml = await readFile(real, 'utf8');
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

// Recusas da listagem, que se repete a cada tela: um aviso por arquivo e versão.
const xmlsAvisados = new Map<string, string>();
const pdfsAvisados = new Map<string, string>();

async function umaVez(avisados: Map<string, string>, caminho: string, avisarAgora: () => void): Promise<void> {
  const info = await lstat(caminho).catch(() => null);
  const versao = `${info?.mtimeMs}:${info?.size}`;
  if (avisados.get(caminho) === versao) return;
  avisados.set(caminho, versao);
  avisarAgora();
}

// Os caches são por caminho: sem isto, arquivo apagado ficaria na memória até o painel fechar.
function esquecer(cache: Map<string, unknown>, vistos: Set<string>): void {
  for (const caminho of cache.keys()) if (!vistos.has(caminho)) cache.delete(caminho);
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
  raizReal: () => Promise<string> = () => realpath(outputDir),
): Promise<{ real: string; info: Stats } | 'recusado' | null> {
  try {
    const info = await lstat(caminho);
    if (!info.isFile()) return 'recusado';
    // O arquivo pode ser comum e a pasta dele ser um link para fora.
    const real = await realpath(caminho);
    const dentro = relative(await raizReal(), real);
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

/**
 * Só o começo e o fim, que é o que a conferência olha. O tamanho vem do arquivo já aberto: entre o
 * lstat e a abertura ele pode ter sido trocado. pontas null: leitura curta, o arquivo mudou no meio.
 */
export async function lerPontas(
  arquivo: Pick<FileHandle, 'stat' | 'read'>,
): Promise<{ pontas: Buffer | null; versao: string }> {
  const { size, mtimeMs } = await arquivo.stat();
  const inicio = Buffer.alloc(Math.min(size, 8));
  const fim = Buffer.alloc(Math.min(size, PDF_JANELA_DO_FIM));
  const doInicio = await arquivo.read(inicio, 0, inicio.length, 0);
  const doFim = await arquivo.read(fim, 0, fim.length, size - fim.length);
  const curta = doInicio.bytesRead < inicio.length || doFim.bytesRead < fim.length;
  return { pontas: curta ? null : Buffer.concat([inicio, fim]), versao: `${mtimeMs}:${size}` };
}

async function temPdfEmCache(
  outputDir: string,
  chave: string,
  raizReal: () => Promise<string>,
): Promise<boolean> {
  const caminho = caminhoDoPdf(outputDir, chave);
  try {
    const achado = await localizarNaSaida(outputDir, caminho, raizReal);
    if (achado === null) return false;
    if (achado === 'recusado') {
      await umaVez(pdfsAvisados, caminho, () => avisar('PDF não usado', chave, RECUSADO));
      return false;
    }
    // Já recusado e sem mudança: não relê nem avisa de novo.
    if (pdfsAvisados.get(caminho) === `corrompido ${achado.info.mtimeMs}:${achado.info.size}`) return false;
    const arquivo = await open(achado.real, 'r');
    let lido: Awaited<ReturnType<typeof lerPontas>>;
    try {
      lido = await lerPontas(arquivo);
    } finally {
      await arquivo.close();
    }
    // Leitura curta não é veredito sobre o arquivo: não vai para o cache.
    if (!lido.pontas) {
      await umaVez(pdfsAvisados, caminho, () => avisar('PDF não usado', chave, 'leitura incompleta'));
      return false;
    }
    if (pdfInteiro(lido.pontas, chave)) return true;
    pdfsAvisados.set(caminho, `corrompido ${lido.versao}`);
    return false;
  } catch (err: unknown) {
    // Apagado entre a conferência e a abertura: é ausência.
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') return false;
    await umaVez(pdfsAvisados, caminho, () => avisar('PDF não usado', chave, err));
    return false;
  }
}

// Pela listagem da pasta, e não pelo que foi conferido: cada mês confere só os PDFs dele.
async function esquecerPdfsApagados(outputDir: string): Promise<void> {
  const nomes = await readdir(outputDir).then((lista) => new Set(lista.map((n) => n.toLowerCase())), () => null);
  if (!nomes) return;
  for (const caminho of pdfsAvisados.keys()) {
    // O Windows acha o arquivo com qualquer caixa no nome.
    if (!nomes.has(basename(caminho).toLowerCase())) pdfsAvisados.delete(caminho);
  }
}

/** Uma passada pela pasta de saída. */
interface Varredura {
  outputDir: string;
  /** XMLs que existiam nesta passada. */
  vistos: Set<string>;
  /** realpath da pasta de saída, resolvido uma vez por passada. */
  raizReal: () => Promise<string>;
}

/** Chave do banco com espaços ou "NFS" na frente vira a de 50 dígitos; o que não chega a isso fica como está. */
function chaveCanonica(bruta: string): string {
  const chave = String(bruta).trim().replace(/^NFS(?=\d{50}$)/, '');
  return chaveAcessoValida(chave) ? chave : bruta;
}

// A listagem repete a cada tela: cada aviso sai uma vez.
const avisosDeChave = new Set<string>();

function avisarChaveDoBanco(motivo: string, chave: string): void {
  const aviso = `[notas] ${motivo}, chave ${chave}`;
  if (avisosDeChave.has(aviso)) return;
  avisosDeChave.add(aviso);
  console.warn(aviso);
}

/**
 * Cada chave é usada por uma linha só: a de chave exata ou, na falta, a primeira fora do padrão.
 * As outras ficam como estão no banco, em vez de somar o mesmo XML duas vezes.
 */
function donasDasChaves(registros: Registro[]): Map<string, Registro> {
  const donas = new Map<string, Registro>();
  for (const registro of registros) {
    const chave = chaveCanonica(registro.chave_acesso);
    if (!donas.has(chave) || registro.chave_acesso === chave) donas.set(chave, registro);
  }
  return donas;
}

function chaveDaLinha(registro: Registro, donas: Map<string, Registro>): string {
  const chave = chaveCanonica(registro.chave_acesso);
  if (chave === registro.chave_acesso) return chave;
  if (donas.get(chave) !== registro) {
    avisarChaveDoBanco('chave repetida no banco; linha fora do padrão mantida com os dados do banco', chave);
    return registro.chave_acesso;
  }
  avisarChaveDoBanco('chave fora do padrão no banco; usada a forma de 50 dígitos', chave);
  return chave;
}

async function montarNota(
  registro: Registro,
  chave: string,
  { outputDir, vistos, raizReal }: Varredura,
): Promise<NotaListada | null> {
  let temXml = false;
  let doXml: CamposDoXml | null = null;
  // A chave vira nome de arquivo: só toca o disco com 50 dígitos.
  const chaveOk = chaveAcessoValida(chave);
  if (chaveOk) {
    const caminho = caminhoDoXml(outputDir, chave);
    try {
      const achado = await localizarNaSaida(outputDir, caminho, raizReal);
      if (achado !== null) vistos.add(caminho);
      if (achado === 'recusado') {
        await umaVez(xmlsAvisados, caminho, () => avisar('XML não usado', chave, RECUSADO));
      } else if (achado) {
        temXml = true;
        doXml = await lerXmlAutorizado(caminho, achado, chave);
      }
    } catch (err: unknown) {
      if ((err as NodeJS.ErrnoException).code !== 'ENOENT') {
        vistos.add(caminho);
        await umaVez(xmlsAvisados, caminho, () => avisar('XML não usado', chave, err));
      }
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
    // Conferido depois, só no mês pedido.
    temPdf: false,
  };
}

function lerRegistros(dbPath: string): Registro[] {
  if (!existsSync(dbPath)) return [];
  // Mesma espera do store.ts: uma trava curta de quem grava não vira erro.
  const db = new DatabaseSync(dbPath, { readOnly: true, timeout: 5000 });
  try {
    return db.prepare(`
      SELECT n.chave_acesso, n.ndps, n.id_venda, n.emitida_em, v.valor, v.nome, v.cpf_cnpj, v.data_venda
      FROM notas n LEFT JOIN vendas v ON v.id_venda = n.id_venda
      ORDER BY n.emitida_em, n.ndps
    `).all() as unknown as Registro[];
  } finally {
    db.close();
  }
}

// Pasta que é link não é varrida: o que está do outro lado não é "autorizacao".
async function nomesDosXmls(outputDir: string): Promise<{ nomes: string[] } | { motivo: string }> {
  const pasta = join(outputDir, 'autorizacao');
  const info = await lstat(pasta);
  if (info.isSymbolicLink()) return { motivo: 'autorizacao/ é link' };
  if (!info.isDirectory()) return { motivo: 'autorizacao não é uma pasta' };
  const nomes = await readdir(pasta);
  return { nomes: nomes.filter((nome) => nome.toLowerCase().endsWith('.xml')).sort() };
}

function motivoSemBusca(err: unknown): string {
  const { code } = err as NodeJS.ErrnoException;
  if (code === 'ENOENT') return 'pasta autorizacao/ não existe';
  if (code === 'ENOTDIR') return 'autorizacao não é uma pasta';
  return `não foi possível listar autorizacao/ (${code ?? 'erro desconhecido'})`;
}

type Orfa = NotaOrfa & { competencia: string };

/** null: não é candidata agora (recém-escrita ou sumiu). 'nao-lido': é, mas não deu para usar. */
async function montarOrfa(
  nome: string,
  { outputDir, vistos, raizReal }: Varredura,
  idadeMinimaMs: number,
): Promise<Orfa | 'nao-lido' | null> {
  const caminho = join(outputDir, 'autorizacao', nome);
  const chave = nome.slice(0, -'.xml'.length);
  vistos.add(caminho);
  try {
    const { mtimeMs } = await lstat(caminho);
    // Em módulo: data muito no futuro (relógio errado) não esconde o arquivo para sempre.
    if (Math.abs(Date.now() - mtimeMs) < idadeMinimaMs) return null;
    if (!chaveAcessoValida(chave)) {
      await umaVez(xmlsAvisados, caminho, () => {
        console.warn(mascararDocumentos(`[notas] XML ignorado, nome não é <chave de 50 dígitos>.xml: ${nome}`));
      });
      return 'nao-lido';
    }
    const achado = await localizarNaSaida(outputDir, caminho, raizReal);
    if (achado === null) return null;
    if (achado === 'recusado') {
      await umaVez(xmlsAvisados, caminho, () => avisar('XML de órfã não usado', chave, RECUSADO));
      return 'nao-lido';
    }
    // O leitor já recusa e avisa: chave divergente, XML ilegível e sem competência.
    const doXml = await lerXmlAutorizado(caminho, achado, chave);
    if (!doXml) return 'nao-lido';
    const { competencia, ndps, nNFSe, tomador, valor, homologacao } = doXml;
    return {
      competencia, chave, ndps, nNFSe, tomador, valor, homologacao,
      temXml: true,
      temPdf: false,
    };
  } catch (err: unknown) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') return null;
    await umaVez(xmlsAvisados, caminho, () => avisar('XML de órfã não usado', nome, err));
    return 'nao-lido';
  }
}

async function lerNotas(dbPath: string, outputDir: string, idadeMinimaOrfaMs: number) {
  let raiz: string | undefined;
  // Só o sucesso fica guardado: uma falha passageira não contamina o resto da passada.
  const varredura: Varredura = { outputDir, vistos: new Set(), raizReal: async () => (raiz ??= await realpath(outputDir)) };
  // A busca de órfãs é um alerta: se falhar, o Fechamento sai assim mesmo e diz que não procurou.
  let nomes: string[] = [];
  let orfasIndisponiveis: string | undefined;
  let detalhe = '';
  let pastaAusente = false;
  try {
    // Antes do banco, o que reduz a chance de uma emissão em andamento aparecer como órfã.
    const busca = await nomesDosXmls(outputDir);
    if ('nomes' in busca) nomes = busca.nomes;
    else orfasIndisponiveis = busca.motivo;
  } catch (err: unknown) {
    orfasIndisponiveis = motivoSemBusca(err);
    detalhe = `. ${String(err)}`;
    pastaAusente = (err as NodeJS.ErrnoException).code === 'ENOENT';
  }
  // Pasta ausente é normal antes da primeira emissão: a tela avisa, o terminal não precisa.
  if (orfasIndisponiveis && !pastaAusente) {
    console.warn(mascararDocumentos(`[notas] órfãs não procuradas: ${orfasIndisponiveis}${detalhe}`));
  }
  const registros = lerRegistros(dbPath);
  const donas = donasDasChaves(registros);
  const notas: NotaListada[] = [];
  for (const registro of registros) {
    const nota = await montarNota(registro, chaveDaLinha(registro, donas), varredura);
    if (nota) notas.push(nota);
  }
  // Pela chave, não pelo nome do arquivo: <chave>.XML de Nota registrada não é órfã.
  const orfas = new Map<string, Orfa>();
  let xmlsNaoLidos = 0;
  for (const nome of nomes) {
    if (donas.has(nome.slice(0, -'.xml'.length))) continue;
    const orfa = await montarOrfa(nome, varredura, idadeMinimaOrfaMs);
    if (orfa === 'nao-lido') xmlsNaoLidos++;
    // Por chave: .xml e .XML da mesma Nota (Linux) são uma órfã só.
    else if (orfa) orfas.set(orfa.chave, orfa);
  }
  esquecer(jaLidos, varredura.vistos);
  esquecer(xmlsAvisados, varredura.vistos);
  const falhas: FalhasDaBusca = { xmlsNaoLidos, ...(orfasIndisponiveis && { orfasIndisponiveis }) };
  // Sem data não há mês: o que ficou de fora é contado para o Fechamento inteiro.
  const foraDoTotal = registros.length - notas.length;
  return { notas, orfas: [...orfas.values()], foraDoTotal, falhas, raizReal: varredura.raizReal };
}

// Homologação não tem valor fiscal. Soma em centavos para o total não carregar resíduo binário.
function fechar(notas: NotaListada[]): { total: number; quantidade: number } {
  const fiscais = notas.filter((nota) => !nota.homologacao);
  const centavos = fiscais.reduce((soma, nota) => soma + Math.round((nota.valor ?? 0) * 100), 0);
  return { total: centavos / 100, quantidade: fiscais.length };
}

export async function listarCompetencias(
  dbPath: string,
  outputDir: string,
  idadeMinimaOrfaMs = IDADE_MINIMA_DA_ORFA_MS,
): Promise<{ competencias: CompetenciaResumo[]; foraDoTotal: number } & FalhasDaBusca> {
  const { notas, orfas, foraDoTotal, falhas } = await lerNotas(dbPath, outputDir, idadeMinimaOrfaMs);
  const meses = [...new Set([...notas, ...orfas].map((item) => item.competencia))];
  const competencias = meses
    .sort((a, b) => b.localeCompare(a))
    .map((competencia) => {
      const doMes = notas.filter((nota) => nota.competencia === competencia);
      return {
        competencia,
        ...fechar(doMes),
        estimada: doMes.some((nota) => nota.competenciaEstimada),
        orfas: orfas.filter((orfa) => orfa.competencia === competencia).length,
      };
    });
  return { competencias, foraDoTotal, ...falhas };
}

export async function notasDaCompetencia(
  dbPath: string,
  outputDir: string,
  competencia: string,
  idadeMinimaOrfaMs = IDADE_MINIMA_DA_ORFA_MS,
) {
  const lidas = await lerNotas(dbPath, outputDir, idadeMinimaOrfaMs);
  const notas = lidas.notas.filter((nota) => nota.competencia === competencia);
  const orfas: NotaOrfa[] = lidas.orfas
    .filter((orfa) => orfa.competencia === competencia)
    .sort((a, b) => (a.ndps ?? 0) - (b.ndps ?? 0))
    .map(({ competencia: _, ...orfa }) => orfa);
  await esquecerPdfsApagados(outputDir);
  // Só os PDFs do mês pedido são abertos.
  for (const item of [...notas, ...orfas]) {
    item.temPdf = chaveAcessoValida(item.chave) && await temPdfEmCache(outputDir, item.chave, lidas.raizReal);
  }
  // Só as Notas entram em fechar(): órfã nunca é somada.
  // foraDoTotal sai da mesma leitura que o total: é a ressalva dele.
  return { competencia, notas, orfas, ...fechar(notas), foraDoTotal: lidas.foraDoTotal, ...lidas.falhas };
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
