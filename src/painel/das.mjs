// Conferência do DAS: o navegador e o teste importam este mesmo módulo.

const TOLERANCIA_CENTAVOS = 5;
// Muito acima disso o ponto flutuante já não guarda os centavos.
const GUIA_MAXIMA = 1_000_000_000;

/**
 * Valores em reais, alíquota em %. A conta é feita em centavos inteiros.
 * @param {number} total
 * @param {number | null} aliquotaPct
 * @param {number | null} valorGuia
 * @returns {{ esperado: number | null, diferenca: number | null, confere: boolean | null }}
 */
export function conferirDas(total, aliquotaPct, valorGuia) {
  const neutro = { esperado: null, diferenca: null, confere: null };
  const totalCentavos = Math.round(total * 100);
  const taxa = Math.round(aliquotaPct * 1e6);
  // BigInt lança RangeError com número não finito.
  if (!(total > 0 && aliquotaPct > 0) || !Number.isFinite(totalCentavos) || !Number.isFinite(taxa)) return neutro;
  const guia = valorGuia === null ? null : Math.round(valorGuia * 100);
  if (guia !== null && !(valorGuia >= 0 && Number.isFinite(guia))) return neutro;
  // Os dois fatores são positivos: somar meia unidade arredonda o meio centavo para longe do zero.
  const esperado = Number((BigInt(totalCentavos) * BigInt(taxa) + 50_000_000n) / 100_000_000n);
  if (guia === null) return { esperado: esperado / 100, diferenca: null, confere: null };
  const diferenca = guia - esperado;
  // Guia zerada com DAS esperado é divergência, mesmo dentro da tolerância de arredondamento.
  const confere = guia === 0 && esperado > 0 ? false : Math.abs(diferenca) <= TOLERANCIA_CENTAVOS;
  return { esperado: esperado / 100, diferenca: diferenca / 100, confere };
}

// pt-BR: vírgula decimal e ponto de milhar opcional. Sem vírgula, "5.47" é decimal e "1.234" é milhar.
function normalizarNumero(texto) {
  if (/^[1-9]\d{0,2}(\.\d{3})+(,\d*)?$/.test(texto)) return texto.replaceAll('.', '').replace(',', '.');
  if (/^(\d+([.,]\d*)?|[.,]\d+)$/.test(texto)) return texto.replace(',', '.');
  return null;
}

const invalido = (motivo) => ({ valor: null, motivo });
const casas = (numero) => numero.split('.')[1]?.length ?? 0;

// Formatos que dá para reconhecer ganham o próprio motivo, antes de qualquer contagem de casas.
function motivoDoFormato(texto) {
  if (/^0\d+\.\d{3}/.test(texto)) return 'Um número com ponto de milhar não começa com zero.';
  if (/^[1-9]\d{0,2},\d{3}(\.\d*)?$/.test(texto)) return 'Vírgula é dos centavos e ponto é do milhar, como 1.234,56.';
  if (/^[\d.]*,[\d.]*,[\d.,]*$/.test(texto)) return 'Use uma só vírgula, para os centavos.';
  if (/^[\d.]+(,\d*)?$/.test(texto) && /\..*[.,]/.test(texto) && normalizarNumero(texto) === null) {
    return 'Confira os pontos de milhar: cada grupo tem 3 dígitos, como 1.234,56.';
  }
  return '';
}

/**
 * Campo vazio volta `{ valor: null, motivo: '' }`.
 * @returns {{ valor: number | null, motivo: string }}
 */
export function lerAliquota(entrada) {
  // Só o campo vazio é neutro: um "%" sozinho é entrada inválida.
  if (!entrada.trim()) return { valor: null, motivo: '' };
  const texto = entrada.trim().replace(/\s*%$/, '');
  // Taxa não tem milhar: "5.125" é decimal.
  const semSinal = texto.replace(/^-/, '');
  if (/^\d*([.,]\d*){2,}$/.test(semSinal)) return invalido('Use um só separador decimal, como 5,47.');
  const numero = /^(\d+([.,]\d*)?|[.,]\d+)$/.test(semSinal) ? semSinal.replace(',', '.') : null;
  if (numero === null) return invalido('Digite um número, como 5,47.');
  if (texto.startsWith('-')) return invalido('A alíquota não pode ser negativa.');
  if (casas(numero) > 4) return invalido('Use no máximo 4 casas decimais.');
  const valor = Number(numero);
  if (valor > 100) return invalido('A alíquota não pode passar de 100%.');
  return { valor, motivo: '' };
}

/** @returns {{ valor: number | null, motivo: string }} */
export function lerValorGuia(entrada) {
  if (!entrada.trim()) return { valor: null, motivo: '' };
  const texto = entrada.trim().replace(/^(-?)R\$\s*/i, '$1');
  const semSinal = texto.replace(/^-/, '');
  const formato = motivoDoFormato(semSinal);
  if (formato) return invalido(formato);
  const numero = normalizarNumero(semSinal);
  if (numero === null) return invalido('Digite um número, como 1.234,56.');
  if (texto.startsWith('-')) return invalido('O valor não pode ser negativo.');
  if (casas(numero) > 2) return invalido('Use no máximo 2 casas decimais.');
  const valor = Number(numero);
  if (valor > GUIA_MAXIMA) return invalido('O valor não pode passar de R$ 1.000.000.000,00.');
  return { valor, motivo: '' };
}
