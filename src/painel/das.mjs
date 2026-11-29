// Conferência do DAS: o navegador e o teste importam este mesmo módulo.

const TOLERANCIA_CENTAVOS = 5;

/**
 * Valores em reais, alíquota em %. A conta é feita em centavos inteiros.
 * @param {number} total
 * @param {number | null} aliquotaPct
 * @param {number | null} valorGuia
 * @returns {{ esperado: number | null, diferenca: number | null, confere: boolean | null }}
 */
export function conferirDas(total, aliquotaPct, valorGuia) {
  if (!(total > 0) || !(aliquotaPct > 0)) return { esperado: null, diferenca: null, confere: null };
  // shortcut: a alíquota vale até 6 casas decimais; a guia do DAS não imprime mais que isso.
  const produto = BigInt(Math.round(total * 100)) * BigInt(Math.round(aliquotaPct * 1e6));
  // Os dois fatores são positivos: somar meia unidade arredonda o meio centavo para longe do zero.
  const esperado = Number((produto + 50_000_000n) / 100_000_000n);
  if (!(valorGuia > 0)) return { esperado: esperado / 100, diferenca: null, confere: null };
  const diferenca = Math.round(valorGuia * 100) - esperado;
  return { esperado: esperado / 100, diferenca: diferenca / 100, confere: Math.abs(diferenca) <= TOLERANCIA_CENTAVOS };
}

// pt-BR: vírgula decimal e ponto de milhar opcional. Sem vírgula, "5.47" é decimal e "1.234" é milhar.
function normalizarNumero(texto) {
  if (/^[1-9]\d{0,2}(\.\d{3})+(,\d*)?$/.test(texto)) return texto.replaceAll('.', '').replace(',', '.');
  if (/^(\d+([.,]\d*)?|[.,]\d+)$/.test(texto)) return texto.replace(',', '.');
  return null;
}

const invalido = (motivo) => ({ valor: null, motivo });

/**
 * Campo vazio volta `{ valor: null, motivo: '' }`.
 * @returns {{ valor: number | null, motivo: string }}
 */
export function lerAliquota(entrada) {
  const texto = entrada.trim().replace(/\s*%$/, '');
  if (!texto) return { valor: null, motivo: '' };
  // Taxa não tem milhar: "5.125" é decimal.
  const semSinal = texto.replace(/^-/, '');
  const numero = /^(\d+([.,]\d*)?|[.,]\d+)$/.test(semSinal) ? semSinal.replace(',', '.') : null;
  if (numero === null) return invalido('Digite um número, como 5,47.');
  if (texto.startsWith('-')) return invalido('A alíquota não pode ser negativa.');
  const valor = Number(numero);
  if (valor > 100) return invalido('A alíquota não pode passar de 100%.');
  return { valor, motivo: '' };
}

/** @returns {{ valor: number | null, motivo: string }} */
export function lerValorGuia(entrada) {
  const texto = entrada.trim().replace(/^R\$\s*/i, '');
  if (!texto) return { valor: null, motivo: '' };
  const numero = normalizarNumero(texto.replace(/^-/, ''));
  if (numero === null) return invalido('Digite um número, como 1.234,56.');
  if (texto.startsWith('-')) return invalido('O valor não pode ser negativo.');
  if ((numero.split('.')[1]?.length ?? 0) > 2) return invalido('Use no máximo 2 casas decimais.');
  const valor = Number(numero);
  if (!Number.isSafeInteger(Math.round(valor * 100))) return invalido('Valor grande demais.');
  return { valor, motivo: '' };
}
